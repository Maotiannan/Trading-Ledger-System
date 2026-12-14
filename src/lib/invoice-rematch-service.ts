import { db } from '@/lib/db';
import { createApiError } from '@/lib/api-error';
import { recordAuditEvent } from '@/lib/audit';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { updateOrderBalance } from '@/lib/matching';
import { lockMatchingCustomer, lockMatchingOrder, orderMatchingWhere, receiptMatchingWhere } from '@/lib/ledger-matching-scope';
import { managedOwnershipWhere } from '@/lib/resource-visibility';
import { lockOrderSnapshots, lockReceiptBalances } from '@/lib/order-balance-lock';
import { assertUnlinkedOrders } from '@/lib/integrations/mucont-invoice-guard';
import { resolveCustomer } from '@/lib/customer-matching';
import { deriveOrderGroupKey } from '@/lib/order-group';
import { applySystemPoolRepairs, previewSystemPoolRepairs } from '@/lib/invoice-system-pool-reconciliation';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { normalizeOrderNo } from '@/lib/order-alias';
import { consolidateGroupedOrders, findOrderIdByNoOrAlias } from '@/lib/order-alias-db';
import { SYSTEM_POOL_INVOICE_NOS } from '@/lib/payment-type-classifier';
import type { CurrentUser } from '@/lib/request-auth';
import { runFinancialTransaction as runInTransaction } from '@/lib/transaction';
import { cancelSourceNotificationsInTransaction, refreshOrderLinkedNotificationsInTransaction } from '@/lib/email/email-notification-projector';

export type RematchConflictGroup = {
  groupId: string;
  groupType: 'exact' | 'customer-group';
  groupKey: string;
  orders: Array<{
    id: string;
    invoiceId: string;
    invNo: string;
    orderNo: string;
    amount: number;
    orderBalance: number;
    receiptCount: number;
    createdAt: Date;
  }>;
};

function rematchOrderWhere(ownerIds: string[]) {
  return { ...orderMatchingWhere(ownerIds), receipts: { every: receiptMatchingWhere(ownerIds) } };
}

export async function rematchAllOrders(ownerIds: string[], actorId: string) {
  const receiptVisibilityWhere = receiptMatchingWhere(ownerIds);
  const orderVisibilityWhere = { ...rematchOrderWhere(ownerIds), mucontGroup: null };

  const allOrders = await db.order.findMany({
    where: orderVisibilityWhere,
    include: {
      invoice: true,
      receipts: true,
    },
  });

  let mergedCount = 0;
  let receiptMatchedCount = 0;
  let customerSyncedCount = 0;
  let deletedInvoiceCount = 0;
  let deletedZeroOrdersCount = 0;

  const orderGroups = new Map<string, typeof allOrders>();
  for (const order of allOrders) {
    const normalizedOrderNo = normalizeOrderNo(order.orderNo);
    const key = normalizedOrderNo;
    if (!orderGroups.has(key)) orderGroups.set(key, []);
    orderGroups.get(key)!.push(order);
  }

  for (const orders of orderGroups.values()) {
    if (orders.length <= 1) continue;
    const targetOrder = orders.find(
      (row) => !SYSTEM_POOL_INVOICE_NOS.has(row.invoice.invNo),
    );
    if (!targetOrder) continue;
    const sourceOrders = orders.filter(
      (row) => row.id !== targetOrder.id && !SYSTEM_POOL_INVOICE_NOS.has(row.invoice.invNo),
    );
    if (sourceOrders.length === 0) continue;
    await runInTransaction(async (tx) => {
      await lockOrderSnapshots(tx, [targetOrder, ...sourceOrders]);
      const lockedIds = [targetOrder.id, ...sourceOrders.map(row => row.id)];
      if (await tx.order.count({ where: { ...orderVisibilityWhere, id: { in: lockedIds } } }) !== lockedIds.length) {
        throw createApiError({ code: 'CONFLICT', status: 409, message: '关联记录已变化，请刷新后重试' });
      }
      await lockMatchingCustomer(tx, ownerIds, targetOrder.customerId);
      for (const sourceOrder of sourceOrders) {
        await tx.receipt.updateMany({
          where: { orderId: sourceOrder.id },
          data: { orderId: targetOrder.id },
        });
        await tx.order.delete({
          where: { id: sourceOrder.id },
        });
        mergedCount++;
      }
      await updateOrderBalance(targetOrder.id, tx);
      await refreshOrderLinkedNotificationsInTransaction(tx, {
        orderIds: [targetOrder.id],
        invoiceIds: Array.from(new Set([
          targetOrder.invoiceId,
          ...sourceOrders.map((row) => row.invoiceId),
        ])),
        actorId,
      });
    });
  }

  const freshOrders = await db.order.findMany({
    where: orderVisibilityWhere,
    select: {
      id: true,
      invoiceId: true,
      orderNo: true,
      customerId: true,
      customerMark: true,
      customerName: true,
      customerPhone: true,
      customerCity: true,
      needsCustomerFix: true,
    },
  });
  const groupMap = new Map<string, typeof freshOrders>();
  for (const row of freshOrders) {
    const key = deriveOrderGroupKey(row.orderNo);
    if (!key) continue;
    if (!groupMap.has(key)) groupMap.set(key, []);
    groupMap.get(key)!.push(row);
  }
  for (const grouped of groupMap.values()) {
    if (grouped.length <= 1) continue;
    const resolved = grouped.find((row) => row.customerId && !row.needsCustomerFix);
    if (!resolved) continue;
    const targetOrderIds = grouped.map((row) => row.id);
    const receiptRows = await db.receipt.findMany({
      where: {
        ...receiptVisibilityWhere,
        orderNo: { not: null },
      },
      select: { id: true, orderNo: true },
    });
    const targetReceiptIds = receiptRows
      .filter((row) => deriveOrderGroupKey(row.orderNo) === deriveOrderGroupKey(resolved.orderNo))
      .map((row) => row.id);
    await runInTransaction(async (tx) => {
      await lockReceiptBalances(tx, targetReceiptIds, targetOrderIds);
      await lockMatchingCustomer(tx, ownerIds, resolved.customerId);
      const touched = await tx.order.updateMany({
        where: { ...orderVisibilityWhere, id: { in: targetOrderIds } },
        data: {
          customerId: resolved.customerId,
          customerMark: resolved.customerMark,
          customerName: resolved.customerName,
          customerPhone: resolved.customerPhone,
          customerCity: resolved.customerCity,
          needsCustomerFix: false,
        },
      });
      customerSyncedCount += touched.count;

      if (targetReceiptIds.length > 0) {
        const syncedReceipts = await tx.receipt.updateMany({
          where: { ...receiptVisibilityWhere, id: { in: targetReceiptIds } },
          data: {
            customerId: resolved.customerId,
            customerMark: resolved.customerMark,
            customerName: resolved.customerName,
            customerPhone: resolved.customerPhone,
            customerCity: resolved.customerCity,
            needsCustomerFix: false,
          },
        });
        customerSyncedCount += syncedReceipts.count;
      }
      await refreshOrderLinkedNotificationsInTransaction(tx, {
        orderIds: targetOrderIds,
        invoiceIds: Array.from(new Set(grouped.map((row) => row.invoiceId))),
        receiptIds: targetReceiptIds,
        actorId,
      });
    });
  }

  for (const row of freshOrders) {
    if (row.customerId || !row.needsCustomerFix) continue;
    const resolved = await resolveCustomer({
      customerMark: typeof row.customerMark === 'string' ? row.customerMark : '',
      customerName: typeof row.customerName === 'string' ? row.customerName : null,
      customerId: null,
      customerOrderNo: row.orderNo,
      ownerIds,
    });
    if (!resolved.customerId || resolved.needsCustomerFix) continue;
    await runInTransaction(async (tx) => {
      await lockMatchingOrder(tx, ownerIds, row.id);
      await lockMatchingCustomer(tx, ownerIds, resolved.customerId);
      await tx.order.update({
        where: { ...orderVisibilityWhere, id: row.id, customerId: null, needsCustomerFix: true },
        data: {
          customerId: resolved.customerId,
          customerMark: resolved.customerMark,
          customerName: resolved.customerName,
          customerPhone: resolved.customerPhone,
          customerCity: resolved.customerCity,
          needsCustomerFix: false,
        },
      });
      await refreshOrderLinkedNotificationsInTransaction(tx, {
        orderIds: [row.id],
        invoiceIds: [row.invoiceId],
        actorId,
      });
    });
    customerSyncedCount++;
  }

  const allReceipts = await db.receipt.findMany({
    where: {
      ...receiptVisibilityWhere,
      orderId: null,
      orderNo: { not: null },
    },
  });
  for (const receipt of allReceipts) {
    if (!receipt.orderNo) continue;
    const matched = await runInTransaction(async (tx) => {
      const sameOrderId = await findOrderIdByNoOrAlias(receipt.orderNo, orderVisibilityWhere, tx);
      if (!sameOrderId) return false;
      await lockReceiptBalances(tx, [receipt.id], [sameOrderId]);
      await lockMatchingOrder(tx, ownerIds, sameOrderId);
      const current = await tx.receipt.findFirst({
        where: { ...receiptVisibilityWhere, id: receipt.id, orderId: null, updatedAt: receipt.updatedAt },
        select: { customerId: true },
      });
      if (!current) return false;
      await lockMatchingCustomer(tx, ownerIds, current.customerId);
      await tx.receipt.update({
        where: { id: receipt.id },
        data: { orderId: sameOrderId },
      });
      await updateOrderBalance(sameOrderId, tx);
      await refreshOrderLinkedNotificationsInTransaction(tx, {
        orderIds: [sameOrderId],
        invoiceIds: [],
        receiptIds: [receipt.id],
        actorId,
      });
      return true;
    });
    if (matched) receiptMatchedCount++;
  }

  const touchedInvoiceIds = Array.from(new Set(allOrders.map((row) => row.invoiceId)));
  const invoices = touchedInvoiceIds.length > 0
    ? await db.invoice.findMany({
        where: { ...managedOwnershipWhere(ownerIds), id: { in: touchedInvoiceIds } },
        select: { id: true, invNo: true, _count: { select: { orders: true } } },
      })
    : [];
  for (const invoice of invoices) {
    if (invoice._count.orders === 0) {
      await runInTransaction(async (tx) => {
        await cancelSourceNotificationsInTransaction(tx, {
          invoiceId: invoice.id,
          actorId,
          reason: 'SOURCE_DELETED',
        });
        await tx.invoice.delete({ where: { ...managedOwnershipWhere(ownerIds), id: invoice.id, orders: { none: {} } } });
      });
      deletedInvoiceCount++;
    }
  }

  const orderIds = await db.order.findMany({
    where: orderVisibilityWhere,
    select: { id: true, invoiceId: true },
  });
  for (const row of orderIds) {
    await runInTransaction(async (tx) => {
      await lockMatchingOrder(tx, ownerIds, row.id);
      await updateOrderBalance(row.id, tx);
    });
  }

  const zeroOrders = await db.order.findMany({
    where: {
      AND: [
        orderVisibilityWhere,
        {
          amount: 0,
          orderBalance: 0,
        },
      ],
    },
    include: {
      _count: { select: { receipts: true } },
    },
  });
  for (const order of zeroOrders) {
    if (order._count.receipts > 0) continue;
    await runInTransaction(async (tx) => {
      await lockOrderSnapshots(tx, [order]);
      await tx.order.delete({ where: { ...orderVisibilityWhere, id: order.id, receipts: { none: {} } } });
      await refreshOrderLinkedNotificationsInTransaction(tx, {
        orderIds: [],
        invoiceIds: [order.invoiceId],
        actorId,
      });
    });
    deletedZeroOrdersCount++;
  }

  const consolidated = await consolidateGroupedOrders({ orderWhere: orderVisibilityWhere });
  if (touchedInvoiceIds.length > 0) {
    await runInTransaction((tx) => refreshOrderLinkedNotificationsInTransaction(tx, {
      orderIds: [],
      invoiceIds: touchedInvoiceIds,
      actorId,
    }));
  }

  return {
    mergedCount,
    receiptMatchedCount,
    customerSyncedCount,
    deletedInvoiceCount,
    deletedZeroOrdersCount,
    groupedMergedCount: consolidated.mergedOrders,
    groupedCreatedCount: consolidated.createdGroups,
  };
}

async function listRematchConflictGroupsByScope(ownerIds: string[]): Promise<RematchConflictGroup[]> {
  const orderVisibilityWhere = rematchOrderWhere(ownerIds);
  const receiptVisibilityWhere = receiptMatchingWhere(ownerIds);
  const orders = await db.order.findMany({
    where: orderVisibilityWhere,
    include: {
      invoice: { select: { id: true, invNo: true } },
      _count: { select: { receipts: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  const normalized = (value: string) => value.trim().toLowerCase();
  const exactMap = new Map<string, typeof orders>();
  const groupMap = new Map<string, typeof orders>();
  const unmatchedReceipts = await db.receipt.findMany({
    where: {
      ...receiptVisibilityWhere,
      orderId: null,
      orderNo: { not: null },
    },
    select: { orderNo: true },
  });
  const unmatchedGroupCount = new Map<string, number>();
  for (const receipt of unmatchedReceipts) {
    const key = deriveOrderGroupKey(receipt.orderNo);
    if (!key) continue;
    unmatchedGroupCount.set(key, (unmatchedGroupCount.get(key) || 0) + 1);
  }

  for (const order of orders) {
    const exactKey = normalized(order.orderNo);
    if (!exactMap.has(exactKey)) exactMap.set(exactKey, []);
    exactMap.get(exactKey)!.push(order);

    const groupKey = deriveOrderGroupKey(order.orderNo);
    if (!groupKey) continue;
    if (!groupMap.has(groupKey)) groupMap.set(groupKey, []);
    groupMap.get(groupKey)!.push(order);
  }

  const groups: RematchConflictGroup[] = [];
  for (const [key, rows] of exactMap) {
    if (rows.length <= 1) continue;
    groups.push({
      groupId: `exact:${key}`,
      groupType: 'exact',
      groupKey: key,
      orders: rows.map((row) => ({
        id: row.id,
        invoiceId: row.invoice.id,
        invNo: row.invoice.invNo,
        orderNo: row.orderNo,
        amount: Number(row.amount),
        orderBalance: Number(row.orderBalance),
        receiptCount: row._count.receipts,
        createdAt: row.createdAt,
      })),
    });
  }
  for (const [key, rows] of groupMap) {
    if (rows.length <= 1) continue;
    const uniqueOrderNos = new Set(rows.map((row) => normalized(row.orderNo)));
    if (uniqueOrderNos.size <= 1) continue;
    if (!unmatchedGroupCount.get(key)) continue;
    groups.push({
      groupId: `group:${key}`,
      groupType: 'customer-group',
      groupKey: key,
      orders: rows.map((row) => ({
        id: row.id,
        invoiceId: row.invoice.id,
        invNo: row.invoice.invNo,
        orderNo: row.orderNo,
        amount: Number(row.amount),
        orderBalance: Number(row.orderBalance),
        receiptCount: row._count.receipts,
        createdAt: row.createdAt,
      })),
    });
  }

  groups.sort((a, b) => a.groupId.localeCompare(b.groupId));
  return groups;
}

async function applyRematchConflicts(
  resolutions: Array<{ groupId: string; keepOrderId: string; mode: 'keep' | 'merge'; orderIds: string[] }>,
  ownerIds: string[],
  actorId: string,
) {
  const orderVisibilityWhere = rematchOrderWhere(ownerIds);
  let mergedCount = 0;
  for (const resolution of resolutions) {
    const uniqueOrderIds = Array.from(new Set(resolution.orderIds.filter(Boolean)));
    if (uniqueOrderIds.length <= 1) continue;
    if (!uniqueOrderIds.includes(resolution.keepOrderId)) continue;

    const rows = await db.order.findMany({
      where: {
        AND: [
          { id: { in: uniqueOrderIds } },
          orderVisibilityWhere,
        ],
      },
      include: { receipts: { select: { id: true } } },
    });
    if (rows.length <= 1) continue;

    const keepRow = rows.find((row) => row.id === resolution.keepOrderId);
    if (!keepRow) continue;

    const sourceRows = rows.filter((row) => row.id !== keepRow.id);
    if (sourceRows.length === 0) continue;

    let incrementAmount = 0;
    await runInTransaction(async (tx) => {
      await lockOrderSnapshots(tx, rows);
      await assertUnlinkedOrders(tx, uniqueOrderIds);
      for (const source of sourceRows) {
        await tx.receipt.updateMany({
          where: { orderId: source.id },
          data: { orderId: keepRow.id },
        });
        if (resolution.mode === 'merge') {
          incrementAmount += Number(source.amount);
        }
        await tx.order.delete({ where: { id: source.id } });
        mergedCount++;
      }

      if (incrementAmount !== 0) {
        await tx.order.update({
          where: { id: keepRow.id },
          data: { amount: { increment: incrementAmount } },
        });
      }
      await updateOrderBalance(keepRow.id, tx);
      await refreshOrderLinkedNotificationsInTransaction(tx, {
        orderIds: [keepRow.id],
        invoiceIds: Array.from(new Set(rows.map((row) => row.invoiceId))),
        actorId,
      });
    });
  }

  return { mergedCount };
}

export async function previewInvoiceRematch(currentUser: CurrentUser) {
  const scope = await getHierarchyScope(currentUser);
  const ownerIds = Array.from(scope.ownerVisibleIds);
  const [groups, poolPreview] = await Promise.all([
    listRematchConflictGroupsByScope(ownerIds),
    previewSystemPoolRepairs(db as never, {
      orderWhere: rematchOrderWhere(ownerIds),
      invoiceWhere: { ...managedOwnershipWhere(ownerIds), canceledAt: null },
    }),
  ]);
  return { groups, ...poolPreview };
}

export async function applyInvoiceRematch(
  currentUser: CurrentUser,
  resolutions: Array<{ groupId: string; keepOrderId: string; mode: 'keep' | 'merge'; orderIds: string[] }>,
  poolResolutions: Array<{ sourceOrderId: string; targetInvoiceId: string }> = [],
) {
  const scope = await getHierarchyScope(currentUser);
  const ownerIds = Array.from(scope.ownerVisibleIds);
  const poolApplied = await runInTransaction(async (tx) => {
    const applied = await applySystemPoolRepairs(tx, {
      orderWhere: rematchOrderWhere(ownerIds),
      invoiceWhere: { ...managedOwnershipWhere(ownerIds), canceledAt: null },
      poolResolutions,
      requireAllManual: true,
    });
    const migrations = [...applied.autoMigrations, ...applied.manualMigrations];
    await refreshOrderLinkedNotificationsInTransaction(tx, {
      orderIds: Array.from(new Set(migrations.map((row) => row.targetOrderId))),
      invoiceIds: Array.from(new Set(migrations.map((row) => row.targetInvoiceId))),
      actorId: currentUser.id,
    });
    return applied;
  });
  const applied = await applyRematchConflicts(resolutions, ownerIds, currentUser.id);
  const result = await rematchAllOrders(ownerIds, currentUser.id);
  const message = `冲突处理完成（当前可见范围）：系统池自动修复 ${poolApplied.autoMigrations.length}，系统池人工修复 ${poolApplied.manualMigrations.length}，人工合并 ${applied.mergedCount}，自动合并 ${result.mergedCount}，组合合并 ${result.groupedMergedCount}，补匹配收据 ${result.receiptMatchedCount}，同步客户 ${result.customerSyncedCount}，清理空账单 ${result.deletedInvoiceCount}，清理空订单 ${result.deletedZeroOrdersCount}`;
  await recordAuditEvent({
    action: auditActions.INVOICE_REMATCH_APPLY,
    actorId: currentUser.id,
    targetType: auditTargetTypes.INVOICE,
    metadata: {
      manualMerged: applied.mergedCount,
      systemPoolAutoMigrations: poolApplied.autoMigrations,
      systemPoolManualMigrations: poolApplied.manualMigrations,
      systemPoolSkipped: poolApplied.skipped,
      ...result,
    },
  });
  return { message };
}

export async function rematchInvoices(currentUser: CurrentUser) {
  const scope = await getHierarchyScope(currentUser);
  const ownerIds = Array.from(scope.ownerVisibleIds);
  const poolApplied = await runInTransaction(async (tx) => {
    const applied = await applySystemPoolRepairs(tx, {
      orderWhere: rematchOrderWhere(ownerIds),
      invoiceWhere: { ...managedOwnershipWhere(ownerIds), canceledAt: null },
      poolResolutions: [],
      requireAllManual: false,
    });
    const migrations = [...applied.autoMigrations, ...applied.manualMigrations];
    await refreshOrderLinkedNotificationsInTransaction(tx, {
      orderIds: Array.from(new Set(migrations.map((row) => row.targetOrderId))),
      invoiceIds: Array.from(new Set(migrations.map((row) => row.targetInvoiceId))),
      actorId: currentUser.id,
    });
    return applied;
  });
  const result = await rematchAllOrders(ownerIds, currentUser.id);
  const message = `重新匹配完成（当前可见范围）：系统池自动修复 ${poolApplied.autoMigrations.length}，待人工选择 ${poolApplied.unresolvedManual}，合并重复订单 ${result.mergedCount}，组合合并 ${result.groupedMergedCount}，补匹配收据 ${result.receiptMatchedCount}，同步客户 ${result.customerSyncedCount}，清理空账单 ${result.deletedInvoiceCount}，清理空订单 ${result.deletedZeroOrdersCount}`;
  await recordAuditEvent({
    action: auditActions.INVOICE_REMATCH,
    actorId: currentUser.id,
    targetType: auditTargetTypes.INVOICE,
    metadata: {
      ...result,
      systemPoolAutoMigrations: poolApplied.autoMigrations,
      systemPoolSkipped: poolApplied.skipped,
      unresolvedSystemPoolRepairs: poolApplied.unresolvedManual,
    },
  });
  return { message };
}
