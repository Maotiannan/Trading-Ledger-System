import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { resolveCustomer } from '@/lib/customer-matching';
import {
  migrateSystemPoolOrderForInvoiceRow,
  type SystemPoolMigrationAudit,
  type SystemPoolOperationSource,
} from '@/lib/invoice-system-pool-reconciliation';
import { updateOrderBalance } from '@/lib/matching';
import { buildOrderNoWithAliases, normalizeOrderNo } from '@/lib/order-alias';
import {
  consolidateGroupedOrders,
  findOrderIdByNoOrAliasWithExecutor,
  syncOrderAliases,
} from '@/lib/order-alias-db';
import { serializeOrderTokens } from '@/lib/tokenizer';
import { runFinancialTransaction as runInTransaction, type DbTransactionClient } from '@/lib/transaction';
import { lockReceiptBalances } from '@/lib/order-balance-lock';
import { assertUnlinkedInvoice, assertUnlinkedOrders } from '@/lib/integrations/mucont-invoice-guard';
import { lockMatchingOrder, lockMatchingCustomer, orderMatchingWhere, receiptMatchingWhere } from '@/lib/ledger-matching-scope';
import { managedOwnershipWhere } from '@/lib/resource-visibility';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import type { CurrentUser } from '@/lib/request-auth';
import { createApiError } from '@/lib/api-error';
import {
  projectInvoiceEventsInTransaction,
  refreshOrderLinkedNotificationsInTransaction,
} from '@/lib/email/email-notification-projector';

export type InvoiceOrderInput = {
  orderNo: string;
  amount: number;
  customerMark: string;
  customerName?: string | null;
  customerId?: string | null;
};

type PreparedInvoiceOrderInput = {
  canonicalOrderNo: string;
  amountNumber: number;
  customerResolution: Awaited<ReturnType<typeof resolveCustomer>>;
};

function parseInvoiceOrders(orders: InvoiceOrderInput[]) {
  const rows = [];
  for (const row of orders) {
    const { canonicalOrderNo } = buildOrderNoWithAliases(typeof row.orderNo === 'string' ? row.orderNo.trim() : '');
    const amountNumber = Number(row.amount);
    const customerMark = typeof row.customerMark === 'string' ? row.customerMark.trim() : '';
    if (!canonicalOrderNo || !Number.isFinite(amountNumber) || amountNumber <= 0 || !customerMark) return null;
    rows.push({
      canonicalOrderNo, amountNumber, customerMark,
      customerName: typeof row.customerName === 'string' ? row.customerName.trim() || null : null,
      customerId: typeof row.customerId === 'string' ? row.customerId.trim() || null : null,
    });
  }
  return rows;
}

async function persistInvoiceWithOrders(
  tx: DbTransactionClient,
  input: {
    normalizedInvNo: string;
    preparedOrders: PreparedInvoiceOrderInput[];
    createdBy: string;
    ownerIds: string[];
    operationSource: SystemPoolOperationSource;
    shipDate?: Date | null;
    releaseDate?: Date | null;
  }
) {
  const invoiceOwnership = managedOwnershipWhere(input.ownerIds);
  const scopedOrders = orderMatchingWhere(input.ownerIds);
  await tx.$queryRaw(Prisma.sql`SELECT id FROM Invoice WHERE invNo = ${input.normalizedInvNo} FOR UPDATE`);
  let targetInvoice = await tx.invoice.findFirst({
    where: { invNo: input.normalizedInvNo },
    select: { id: true, invNo: true, shipDate: true, releaseDate: true, createdBy: true, managedById: true },
  });
  if (targetInvoice && !input.ownerIds.includes(targetInvoice.managedById || targetInvoice.createdBy)) {
    throw createApiError({ code: 'CONFLICT', status: 409, message: '账单号不可用，请核对账单号' });
  }
  const beforeShipDate = targetInvoice?.shipDate ?? null;
  const beforeReleaseDate = targetInvoice?.releaseDate ?? null;
  if (targetInvoice) await assertUnlinkedInvoice(tx, targetInvoice.id);

  if (!targetInvoice) {
    targetInvoice = await tx.invoice.create({
      data: {
        invNo: input.normalizedInvNo,
        createdBy: input.createdBy,
        shipDate: input.shipDate ?? null,
        releaseDate: input.releaseDate ?? null,
      },
      select: { id: true, invNo: true, shipDate: true, releaseDate: true, createdBy: true, managedById: true },
    });
  } else if (input.shipDate !== undefined || input.releaseDate !== undefined) {
    await tx.invoice.update({
      where: { id: targetInvoice.id, ...invoiceOwnership },
      data: {
        ...(input.shipDate !== undefined ? { shipDate: input.shipDate } : {}),
        ...(input.releaseDate !== undefined ? { releaseDate: input.releaseDate } : {}),
      },
    });
  }

  const mergedOrdersInfo: string[] = [];
  const touchedOrderIds = new Set<string>();
  const poolMigrations: SystemPoolMigrationAudit[] = [];

  for (const preparedOrder of input.preparedOrders) {
    const { canonicalOrderNo, amountNumber, customerResolution } = preparedOrder;

    const existingInTargetId = await findOrderIdByNoOrAliasWithExecutor(
      tx,
      canonicalOrderNo,
      { invoiceId: targetInvoice.id, ...scopedOrders }
    );
    const existingInTarget = existingInTargetId
      ? await tx.order.findUnique({
          where: { id: existingInTargetId },
          select: { id: true, orderNo: true },
        })
      : null;

    if (existingInTarget) await lockMatchingOrder(tx, input.ownerIds, existingInTarget.id);
    await lockMatchingCustomer(tx, input.ownerIds, customerResolution.customerId);

    if (existingInTarget) {
      await tx.order.update({
        where: { id: existingInTarget.id },
        data: {
          ...(normalizeOrderNo(existingInTarget.orderNo) !== normalizeOrderNo(canonicalOrderNo)
            ? {
                orderNo: canonicalOrderNo,
                tokens: serializeOrderTokens(canonicalOrderNo),
              }
            : {}),
          amount: { increment: amountNumber },
          orderBalance: { increment: amountNumber },
          customerId: customerResolution.customerId,
          customerMark: customerResolution.customerMark,
          customerName: customerResolution.customerName,
          customerPhone: customerResolution.customerPhone,
          customerCity: customerResolution.customerCity,
          needsCustomerFix: customerResolution.needsCustomerFix,
        },
      });
      await syncOrderAliases(tx, existingInTarget.id, canonicalOrderNo);
    }

    const migrated = await migrateSystemPoolOrderForInvoiceRow(tx, {
      orderNo: canonicalOrderNo,
      targetInvoice,
      ownerIds: input.ownerIds,
      authoritativeAmount: amountNumber,
      targetOrderId: existingInTarget?.id ?? null,
      customer: customerResolution,
      operationSource: input.operationSource,
    });
    if (migrated) {
      touchedOrderIds.add(migrated.targetOrderId);
      poolMigrations.push(migrated.audit);
      mergedOrdersInfo.push(`${canonicalOrderNo} (from ${migrated.audit.sourcePool})`);
      continue;
    }

    if (existingInTarget) {
      touchedOrderIds.add(existingInTarget.id);
      continue;
    }

    const existingGlobalId = await findOrderIdByNoOrAliasWithExecutor(tx, canonicalOrderNo, scopedOrders);
    const existingGlobalOrder = existingGlobalId
      ? await tx.order.findUnique({
          where: { id: existingGlobalId },
          include: { invoice: true },
        })
      : null;
    if (existingGlobalOrder) {
      await lockMatchingOrder(tx, input.ownerIds, existingGlobalOrder.id);
      await assertUnlinkedOrders(tx, [existingGlobalOrder.id]);
      await tx.order.update({
        where: { id: existingGlobalOrder.id },
        data: {
          ...(normalizeOrderNo(existingGlobalOrder.orderNo) !== normalizeOrderNo(canonicalOrderNo)
            ? {
                orderNo: canonicalOrderNo,
                tokens: serializeOrderTokens(canonicalOrderNo),
              }
            : {}),
          amount: { increment: amountNumber },
          orderBalance: { increment: amountNumber },
          customerId: customerResolution.customerId,
          customerMark: customerResolution.customerMark,
          customerName: customerResolution.customerName,
          customerPhone: customerResolution.customerPhone,
          customerCity: customerResolution.customerCity,
          needsCustomerFix: customerResolution.needsCustomerFix,
        },
      });
      await syncOrderAliases(tx, existingGlobalOrder.id, canonicalOrderNo);
      touchedOrderIds.add(existingGlobalOrder.id);
      mergedOrdersInfo.push(`${canonicalOrderNo} (merged into invoice ${existingGlobalOrder.invoice.invNo})`);
      continue;
    }

    const created = await tx.order.create({
      data: {
        invoiceId: targetInvoice.id,
        orderNo: canonicalOrderNo,
        tokens: serializeOrderTokens(canonicalOrderNo),
        amount: amountNumber,
        orderBalance: amountNumber,
        createdBy: input.createdBy,
        customerId: customerResolution.customerId,
        customerMark: customerResolution.customerMark,
        customerName: customerResolution.customerName,
        customerPhone: customerResolution.customerPhone,
        customerCity: customerResolution.customerCity,
        needsCustomerFix: customerResolution.needsCustomerFix,
      },
      select: { id: true, orderNo: true },
    });
    await syncOrderAliases(tx, created.id, canonicalOrderNo);
    touchedOrderIds.add(created.id);
  }

  await refreshOrderLinkedNotificationsInTransaction(tx, {
    orderIds: Array.from(touchedOrderIds),
    invoiceIds: [targetInvoice.id],
    actorId: input.createdBy,
  });
  await projectInvoiceEventsInTransaction(tx, {
    invoiceId: targetInvoice.id,
    beforeShipDate,
    beforeReleaseDate,
    actorId: input.createdBy,
  });

  return {
    targetInvoiceId: targetInvoice.id,
    touchedOrderIds: Array.from(touchedOrderIds),
    mergedOrdersInfo,
    poolMigrations,
  };
}

async function reconcileTouchedOrders(orderIds: string[], actor: CurrentUser): Promise<void> {
  for (const orderId of orderIds) {
    await runInTransaction(async (tx) => {
      const ownerIds = [...(await getHierarchyScope(actor, tx)).ownerVisibleIds];
      const order = await tx.order.findFirst({
        where: { id: orderId, ...orderMatchingWhere(ownerIds) },
        select: { id: true, orderNo: true, customerId: true, aliases: { select: { aliasNo: true } } },
      });
      if (!order) return;
      await assertUnlinkedOrders(tx, [orderId]);

      const orderNos = [...new Set([order.orderNo, ...order.aliases.map(row => row.aliasNo)])];
      const receiptScope = receiptMatchingWhere(ownerIds);
      const deposits = await tx.receipt.findMany({
        where: { AND: [
          receiptScope,
          { funding: null, isDeposit: true, isMerged: false, orderNo: { in: orderNos } },
          { OR: [{ orderId: null }, { order: { settlements: { none: { kind: 'LEGACY', reversedAt: null } } } }] },
          ...(order.customerId ? [{ OR: [{ customerId: null }, { customerId: order.customerId }] }] : []),
        ] },
        select: { id: true, orderNo: true, customerId: true },
      });

      await lockReceiptBalances(tx, deposits.map(deposit => deposit.id), [orderId]);
      await lockMatchingOrder(tx, ownerIds, orderId);
      const locked = await tx.order.findUnique({ where: { id: orderId }, select: { orderNo: true, customerId: true } });
      if (!locked || locked.orderNo !== order.orderNo || locked.customerId !== order.customerId) {
        throw createApiError({ code: 'CONFLICT', status: 409, message: '订单已变化，请刷新后重试' });
      }
      for (const deposit of deposits) {
        const current = await tx.receipt.findFirst({ where: { id: deposit.id, funding: null, ...receiptScope } });
        if (!current || current.isMerged || !current.isDeposit
          || current.orderNo !== deposit.orderNo || current.customerId !== deposit.customerId) continue;
        if (current.orderId) await lockMatchingOrder(tx, ownerIds, current.orderId);
        await lockMatchingCustomer(tx, ownerIds, current.customerId);
        await tx.receipt.update({ where: { id: deposit.id }, data: { orderId, isMerged: true } });
        if (current.orderId && current.orderId !== orderId) await updateOrderBalance(current.orderId, tx);
      }

      await updateOrderBalance(orderId, tx);
    });
  }
}

export async function saveInvoiceWithOrders(input: {
  invNo: string;
  orders: InvoiceOrderInput[];
  createdBy: string;
  operationSource: SystemPoolOperationSource;
  shipDate?: Date | null;
  releaseDate?: Date | null;
  currentUser: CurrentUser;
}) {
  const normalizedInvNo = String(input.invNo || '').trim();
  if (!normalizedInvNo) {
    return { ok: false as const, status: 400, error: '账单号不能为空' };
  }
  if (!Array.isArray(input.orders) || input.orders.length === 0) {
    return { ok: false as const, status: 400, error: '订单列表不能为空' };
  }

  const parsed = parseInvoiceOrders(input.orders);
  if (!parsed) {
    return { ok: false as const, status: 400, error: '每一行订单都必须填写 ORDER、AMOUNT(>0)、MARK' };
  }
  const { persisted, hasNeedsCustomerFix, ownerIds } = await runInTransaction(async (tx) => {
    const ownerIds = [...(await getHierarchyScope(input.currentUser, tx)).ownerVisibleIds];
    const preparedOrders: PreparedInvoiceOrderInput[] = [];
    for (const { canonicalOrderNo, amountNumber, ...customer } of parsed) {
      const customerResolution = await resolveCustomer({ ...customer, customerOrderNo: canonicalOrderNo, ownerIds }, tx);
      preparedOrders.push({ canonicalOrderNo, amountNumber, customerResolution });
    }
    const hasNeedsCustomerFix = preparedOrders.some(row => row.customerResolution.needsCustomerFix);
    const persisted = await persistInvoiceWithOrders(tx, {
      normalizedInvNo,
      preparedOrders,
      createdBy: input.createdBy,
      ownerIds,
      operationSource: input.operationSource,
      shipDate: input.shipDate,
      releaseDate: input.releaseDate,
    });
    return { persisted, hasNeedsCustomerFix, ownerIds };
  });

  await consolidateGroupedOrders({
    invoiceIds: [persisted.targetInvoiceId],
    orderWhere: { ...orderMatchingWhere(ownerIds), receipts: { every: receiptMatchingWhere(ownerIds) } },
  });
  await reconcileTouchedOrders(persisted.touchedOrderIds, input.currentUser);

  const invoice = await db.invoice.findUnique({
    where: { id: persisted.targetInvoiceId },
    include: { orders: { where: orderMatchingWhere(ownerIds) } },
  });

  const messageParts: string[] = [];
  if (persisted.mergedOrdersInfo.length > 0) {
    messageParts.push(`部分订单已合并: ${persisted.mergedOrdersInfo.join(', ')}`);
  }
  if (hasNeedsCustomerFix) {
    messageParts.push('请修复客户信息');
  }

  return {
    ok: true as const,
    data: invoice,
    poolMigrations: persisted.poolMigrations,
    message: messageParts.length > 0 ? `账单已保存，${messageParts.join('；')}` : '账单已保存',
  };
}
