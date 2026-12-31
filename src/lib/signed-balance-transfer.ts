import {protectedOrders,protectedConflict} from './relocation/collection';
import { Prisma } from '@prisma/client';
import { recordAuditEventInTransaction } from '@/lib/audit';
import { createApiError } from '@/lib/api-error';
import { findCustomerOrderNameMatchesWithExecutor } from '@/lib/customer-order-name-service';
import { db } from '@/lib/db';
import { ensureDepositPoolInvoice } from '@/lib/matching';
import { toDecimal } from '@/lib/money';
import { executeMutationIntent } from '@/lib/mutation-intent';
import { syncOrderAliases } from '@/lib/order-alias-db';
import { canonicalizeOrderNo, normalizeOrderNo } from '@/lib/order-alias';
import { buildCompositeOrderLookupCandidates } from '@/lib/order-name-kernel';
import { lockReceiptBalances } from '@/lib/order-balance-lock';
import { calculateLiveOrderBalance, updateOrderBalance } from '@/lib/order-balance-service';
import { effectiveReceiptAmount } from '@/lib/order-balance';
import { classifyPaymentType, mapPaymentTypeClassificationToReceiptGenerator, SYSTEM_POOL_INVOICE_NOS } from '@/lib/payment-type-classifier';
import { receiptTransferAmountSelect, receiptBalanceSelect } from '@/lib/prepayments/balance-select';
import { getReceiptGeneratorCustomerName } from '@/lib/receipt-generator-customer';
import { buildReceiptGeneratorLayout, RECEIPT_GENERATOR_RECEIVED_BY } from '@/lib/receipt-generator-layout';
import { allocateNextReceiptNo } from '@/lib/receipt-number';
import type { CurrentUser } from '@/lib/request-auth';
import { buildOrderVisibilityWhere, buildReceiptVisibilityWhere } from '@/lib/resource-visibility';
import { serializeOrderTokens } from '@/lib/tokenizer';
import { runFinancialTransaction, type DbTransactionClient as Tx } from '@/lib/transaction';
import {activeSettlements,businessBalance} from './settlement/balance';
import { signingQuotes } from './settlement/quote';
import { getHierarchyScope } from '@/lib/user-hierarchy';

const transferableStatuses = new Set<string>(['SR_Received', 'Waiting_SWIFT', 'Bank_Transfer', 'RECEIVED']);
const zero = new Prisma.Decimal(0);
const nonnegative = (value: Prisma.Decimal) => Prisma.Decimal.max(value, zero);
const total = (rows: readonly { amount: Prisma.Decimal }[]) => rows.reduce((sum, row) => sum.plus(row.amount), zero);
const issue = (status: 400 | 403 | 409, message: string) => createApiError({
  code: status === 400 ? 'BAD_REQUEST' : status === 403 ? 'FORBIDDEN' : 'CONFLICT', status, message,
});
const orderInclude = { settlements:activeSettlements, customer: true, invoice: { select: { invNo: true } } } as const;
type Order = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;
const sourceSelect = {
  id: true, receiptNo: true, orderId: true, usd: true, status: true,
  funding: { select: { id: true } }, ...receiptTransferAmountSelect,
  detailItems: { select: { detailId: true } },
} as const;

async function checkScope(tx: Tx | typeof db, actor: CurrentUser) {
  if (actor.role !== 'ADMIN') throw issue(403, '只有管理员可以转移余额');
  return [...(await getHierarchyScope(actor, tx)).ownerVisibleIds];
}

async function requireOrder(tx: Tx | typeof db, ids: string[], id: string) {
  const order = await tx.order.findFirst({ where: { id, ...buildOrderVisibilityWhere(ids), canceledAt: null }, include: orderInclude });
  if (!order) throw issue(403, '订单不存在或不在当前管理范围');
  if(await protectedOrders(tx,[id]))protectedConflict();
  if (order.paymentAllocationMode) throw issue(409, '该订单使用预付款分配，请使用定金池的预付款转移入口');
  return order;
}

async function resolveTargetOrder(tx: Tx, ids: string[], actor: CurrentUser, no: string) {
  const candidates = buildCompositeOrderLookupCandidates(no);
  const rows = await tx.order.findMany({
    where: { OR: [{ orderNo: { in: [no, canonicalizeOrderNo(no)] } }, { aliases: { some: { aliasNo: { in: candidates.normalizedOrderNos } } } }] },
    select: { id: true, orderNo: true, canceledAt: true, invoice: { select: { invNo: true } } },
  });
  const active = rows.filter(row => !row.canceledAt);
  const exact = active.filter(row => normalizeOrderNo(row.orderNo) === normalizeOrderNo(no));
  const formal = exact.filter(row => !SYSTEM_POOL_INVOICE_NOS.has(row.invoice.invNo));
  const preferred = formal.length ? formal : active.length ? active : rows;
  if (preferred.length > 1) throw issue(409, '目标单号不唯一，请核对完整订单号');
  if (preferred[0]) {
    const order = await requireOrder(tx, ids, preferred[0].id);
    if (!order.customer || order.needsCustomerFix || !ids.includes(order.customer.ownerId)) {
      throw issue(409, '目标订单客户未正确绑定或不可见，请先修复客户信息');
    }
    return order;
  }

  const tracker = await tx.orderTracker.findMany({
    where: { orderNo: no, archivedAt: null, customer: { ownerId: { in: ids } } },
    select: { customerId: true, customer: true },
  });
  const matches = await findCustomerOrderNameMatchesWithExecutor(tx, ids, no);
  const trackerCustomers = new Map(tracker.flatMap(row => row.customer ? [[row.customer.id, row.customer] as const] : []));
  if (trackerCustomers.size > 1 || (!trackerCustomers.size && matches.length !== 1)) {
    throw issue(400, '目标单号无法唯一匹配客户，请核对订单号或先维护客户');
  }
  const customer = [...trackerCustomers.values()][0] || matches[0].customer;
  const { ownerId } = await tx.customer.findUniqueOrThrow({ where: { id: customer.id }, select: { ownerId: true } });
  const invoiceId = await ensureDepositPoolInvoice(actor.id, tx);
  const order = await tx.order.create({
    data: { invoiceId, orderNo: no, tokens: serializeOrderTokens(no), amount: 0, createdBy: actor.id,
      managedById: ownerId,
      customerId: customer.id, customerMark: customer.mark, customerName: customer.orderName || customer.name,
      customerPhone: customer.phone, customerCity: customer.city, needsCustomerFix: false },
    include: orderInclude,
  });
  await syncOrderAliases(tx, order.id, no);
  return order;
}

async function availableSources(tx: Tx | typeof db, ids: string[], order: Order, omitId?: string) {
  const receipts = await tx.receipt.findMany({ where: { orderId: order.id }, select: sourceSelect });
  const visible = new Set((await tx.receipt.findMany({
    where: { orderId: order.id, ...buildReceiptVisibilityWhere(ids) }, select: { id: true },
  })).map(row => row.id));
  const transfers = await tx.balanceTransfer.findMany({
    where: { fromOrderId: order.id, ...(omitId ? { id: { not: omitId } } : {}), state: { in: ['LEGACY', 'PENDING_SIGNATURE'] } },
    select: { state: true, amount: true, sourceReceiptId: true },
  });
  const pendingDeletions = new Set((await tx.deletionRequest.findMany({ where: { targetType: 'RECEIPT',
    targetId: { in: receipts.map(row => row.id) }, status: 'PENDING' }, select: { targetId: true } })).map(row => row.targetId));
  const frozen = transfers.filter(row => row.state === 'PENDING_SIGNATURE');
  const legacy = total(transfers.filter(row => row.state === 'LEGACY'));
  // An unbound historical transfer cannot be attributed to one of several receipts.
  if (legacy.gt(0) && receipts.filter(row => !row.generatedByBalanceTransfer && !row.funding && row.usd.gt(0)
    && row.status !== 'SIGNING_PENDING').length !== 1) {
    throw issue(409, '该订单的历史转出无法归属到单张原收据，请先核对历史记录');
  }
  const available = nonnegative(businessBalance(order,await calculateLiveOrderBalance(order.id, tx)).negated().minus(total(frozen)));
  const settledSources = new Set(order.settlements?.filter(a=>a.kind==='LEGACY').map(a=>a.receiptId));
  const eligible = receipts.filter(row => !settledSources.has(row.id) && visible.has(row.id) && transferableStatuses.has(row.status) && !row.funding
    && !row.generatedByBalanceTransfer && !row.receiptNo?.startsWith('TRANSFER-') && !pendingDeletions.has(row.id)
    && row.detailItems.length <= 1)
    .map(row => ({ ...row, remaining: nonnegative(effectiveReceiptAmount(row)
      .minus(total(frozen.filter(transfer => transfer.sourceReceiptId === row.id))).minus(legacy)) }))
    .filter(row => row.remaining.gt(0));
  return { available, eligible };
}

export async function listSignedBalanceTransferSources(actor: CurrentUser, fromOrderId: string) {
  const owners = await checkScope(db, actor);
  const order = await requireOrder(db, owners, fromOrderId);
  const { available, eligible } = await availableSources(db, owners, order);
  return { available: available.toFixed(2), receipts: eligible.map(row => ({
    id: row.id, receiptNo: row.receiptNo, status: row.status, available: Prisma.Decimal.min(row.remaining, available).toFixed(2),
  })).filter(row => Number(row.available) > 0) };
}

export async function beginSignedBalanceTransfer(actor: CurrentUser, input: {
  fromOrderId: string; toOrderNo: string; transferAmount: number; sourceReceiptId?: string; requestId: string; receivedBy?: string;
}) {
  const toOrderNo = canonicalizeOrderNo(input.toOrderNo || '');
  const n = input.transferAmount;
  if (!input.fromOrderId || !toOrderNo || !Number.isFinite(n) || n <= 0 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    throw issue(400, '请选择原订单、目标订单并输入正确金额');
  }
  const amount = toDecimal(n);
  const receivedBy = input.receivedBy?.trim() || RECEIPT_GENERATOR_RECEIVED_BY;
  if (![RECEIPT_GENERATOR_RECEIVED_BY, actor.name?.trim()].includes(receivedBy)) {
    throw issue(400, '请选择实际签收人员');
  }
  return runFinancialTransaction(async tx => {
    const owners = await checkScope(tx, actor);
    const from = await requireOrder(tx, owners, input.fromOrderId);
    const result = await executeMutationIntent(tx, { actorId: actor.id, kind: 'signed-balance-transfer', requestId: input.requestId,
      payload: [from.id, toOrderNo, input.sourceReceiptId || null, amount.toFixed(2), receivedBy] }, async () => {
      const to = await resolveTargetOrder(tx, owners, actor, toOrderNo);
      if (from.id === to.id) throw issue(400, '不能转移到同一订单');
      await lockReceiptBalances(tx, input.sourceReceiptId ? [input.sourceReceiptId] : [], [from.id, to.id]);
      const { available, eligible } = await availableSources(tx, owners, from);
      const source = input.sourceReceiptId ? eligible.find(row => row.id === input.sourceReceiptId) : eligible.length === 1 ? eligible[0] : null;
      if (!source) throw issue(409, '原收据不可用，或需要手动选择原收据');
      if (Prisma.Decimal.min(available, source.remaining).lt(amount)) throw issue(409, '转移金额超过当前可用额度，请刷新后重试');

      const receiptNo = await allocateNextReceiptNo(tx);
      const originalCustomer = to.customer!;
      const deposit = to.invoice.invNo === 'DEPOSIT_POOL';
      const pool = SYSTEM_POOL_INVOICE_NOS.has(to.invoice.invNo);
      const invNo = pool ? null : to.invoice.invNo;
      const balanceBefore = pool ? null : await calculateLiveOrderBalance(to.id, tx);
      const priorReceipts = await tx.receipt.findMany({ where: { orderId: to.id }, select: receiptBalanceSelect });
      const quote=!pool && to.customerId ? (await signingQuotes(tx,to.id,[to.customerId],n)).get(to.customerId) : null;
      const paymentType = deposit ? 'Deposit' : quote?.suggestedPaymentType ?? mapPaymentTypeClassificationToReceiptGenerator(classifyPaymentType({
        limits:{minimum:0,maximum:0},balanceAfter: balanceBefore === null ? null : balanceBefore - n, isPoolOrder: pool, isDepositPayment: false,
        isFirstPayment: !priorReceipts.some(row => effectiveReceiptAmount(row).gt(0)),
      }));
      const date = new Date();
      const layout = buildReceiptGeneratorLayout({ receiptNo, orderNo: to.orderNo, invNo,
        customerMark: originalCustomer.mark, customerCompanyName: originalCustomer.companyName,
        customerName: getReceiptGeneratorCustomerName(originalCustomer, to.customerName),
        clientTel: originalCustomer.phone, usdAmount: n, balanceBefore, roundingAdjustment:quote?.roundingAdjustment, paymentType, receivedBy, generatedAt: date,
        transferOrigin: { reference: source.receiptNo || from.orderNo },
      });
      const receipt = await tx.receipt.create({ data: { orderId: to.id, orderNo: to.orderNo, invNo, receiptNo, date,
        status: 'SIGNING_PENDING', usd: amount, payer: layout.clientName, tel: layout.clientTel, isDeposit: deposit, createdBy: actor.id,
        customerId: originalCustomer.id, customerName: layout.customerName, customerMark: originalCustomer.mark,
        customerPhone: originalCustomer.phone, customerCity: originalCustomer.city, needsCustomerFix: false } });
      const session = await tx.receiptGeneratorSession.create({ data: {
        receiptId: receipt.id, receiptNo, orderNo: to.orderNo, invNo, customerId: receipt.customerId,
        customerMark: receipt.customerMark, customerName: receipt.customerName, clientTel: receipt.tel,
        usd: amount, balanceBefore, balanceAfter: layout.balanceAfter, amountInWords: layout.amountInWords,
        motif: layout.motif, layoutSnapshot: layout, createdBy: actor.id,
      } });
      const transfer = await tx.balanceTransfer.create({ data: {
        state: 'PENDING_SIGNATURE', generatedReceiptId: receipt.id, fromOrderId: from.id, toOrderId: to.id, amount,
        sourceReceiptId: source.id, sourceDetailId: source.detailItems[0]?.detailId, createdBy: actor.id,
      } });
      await transferAudit(tx, transfer.id, actor.id, 'balance-transfer.reserved', { receiptNo, receiptId: receipt.id, sourceReceiptId: source.id, amount: amount.toFixed(2) });
      return { transferId: transfer.id, receiptId: receipt.id, receiptNo, sessionId: session.id, targetOrderId: to.id };
    });
    await requireOrder(tx, owners, result.targetOrderId);
    const transfer = await tx.balanceTransfer.findUniqueOrThrow({ where: { id: result.transferId } });
    const active = transfer.state === 'PENDING_SIGNATURE' || transfer.state === 'COMPLETED';
    return { ...result, state: transfer.state, signingPath: active ? '/receipt-generator/' + result.sessionId : null };
  });
}

export function transferAudit(tx: Tx, id: string, actorId: string, action: string, metadata: Prisma.InputJsonObject) {
  return recordAuditEventInTransaction(tx, { action, actorId, targetType: 'BALANCE_TRANSFER', targetId: id, metadata });
}

export async function settleSignedTransfer(tx: Tx, actor: CurrentUser, receiptId: string) {
  const transfer = await tx.balanceTransfer.findUnique({ where: { generatedReceiptId: receiptId } });
  if (!transfer?.sourceReceiptId) return null;
  const owners = [...(await getHierarchyScope(actor, tx)).ownerVisibleIds];
  const from = await requireOrder(tx, owners, transfer.fromOrderId);
  await requireOrder(tx, owners, transfer.toOrderId);
  const pendingDelete = await tx.deletionRequest.findFirst({ where: { targetId: receiptId, targetType: 'RECEIPT', status: 'PENDING' } });
  const { available, eligible } = await availableSources(tx, owners, from, transfer.id);
  const source = eligible.find(row => row.id === transfer.sourceReceiptId);
  if (transfer.state !== 'PENDING_SIGNATURE' || pendingDelete || !source
    || Prisma.Decimal.min(available, source.remaining).lt(transfer.amount)
    || (source.detailItems[0]?.detailId || null) !== transfer.sourceDetailId) {
    throw issue(409, '余额转移已暂停、来源已变化或额度不足，不能定稿');
  }
  await tx.balanceTransfer.update({ where: { id: transfer.id }, data: {
    state: 'COMPLETED', sourceStatus: source.status, completedAt: new Date(),
  } });
  if (effectiveReceiptAmount(source).equals(transfer.amount)) {
    await tx.receipt.update({ where: { id: source.id }, data: { status: 'TRANSFERRED' } });
  }
  await transferAudit(tx, transfer.id, actor.id, 'balance-transfer.completed', {
    sourceReceiptId: source.id, targetReceiptId: receiptId, inheritedStatus: source.status, amount: transfer.amount.toFixed(2),
  });
  return { status: source.status, fromOrderId: from.id };
}

export async function releaseSignedTransfer(tx: Tx, receiptId: string, actorId: string, state: 'ARCHIVED' | 'CANCELLED') {
  const row = await tx.balanceTransfer.findUnique({ where: { generatedReceiptId: receiptId } });
  if (!row?.sourceReceiptId) return null;
  if (row.state !== 'PENDING_SIGNATURE') throw issue(409, '这张已签收据只能通过撤销转移处理');
  await tx.balanceTransfer.update({ where: { id: row.id }, data: { state, generatedReceiptId: null } });
  await transferAudit(tx, row.id, actorId, state === 'ARCHIVED' ? 'balance-transfer.archived' : 'balance-transfer.cancelled', { receiptId });
  return row.id;
}

export async function reserveRestoredTransfer(tx: Tx, actor: CurrentUser, transferId: string, receiptId: string) {
  const transfer = await tx.balanceTransfer.findUniqueOrThrow({ where: { id: transferId } });
  if (transfer.state !== 'ARCHIVED' || !transfer.sourceReceiptId) throw issue(409, '原转移已撤销或不再可恢复');
  const owners = [...(await getHierarchyScope(actor, tx)).ownerVisibleIds];
  await lockReceiptBalances(tx, [transfer.sourceReceiptId], [transfer.fromOrderId, transfer.toOrderId]);
  const from = await requireOrder(tx, owners, transfer.fromOrderId);
  await requireOrder(tx, owners, transfer.toOrderId);
  const { eligible, available } = await availableSources(tx, owners, from);
  const source = eligible.find(row => row.id === transfer.sourceReceiptId);
  if (!source || Prisma.Decimal.min(available, source.remaining).lt(transfer.amount)
    || (source.detailItems[0]?.detailId || null) !== transfer.sourceDetailId) throw issue(409, '原收据的可转额度或付款明细已变化，无法恢复');
  await tx.balanceTransfer.update({ where: { id: transfer.id }, data: { state: 'PENDING_SIGNATURE', generatedReceiptId: receiptId } });
  await transferAudit(tx, transfer.id, actor.id, 'balance-transfer.restored', { receiptId });
}

export async function voidSignedBalanceTransfer(actor: CurrentUser, receiptId: string) {
  return runFinancialTransaction(async tx => {
    const owners = await checkScope(tx, actor);
    const transfer = await tx.balanceTransfer.findUnique({ where: { generatedReceiptId: receiptId },
      include: { generatedReceipt: { include: { detailItems: true, funding: true } }, sourceReceipt: { include: { detailItems: true } } } });
    if (transfer?.state === 'VOIDED') {
      await requireOrder(tx, owners, transfer.fromOrderId);
      await requireOrder(tx, owners, transfer.toOrderId);
      return { message: '余额转移已撤销', alreadyReversed: true };
    }
    if (!transfer?.sourceReceipt || !transfer.generatedReceipt) throw issue(409, '没有可撤销的签名余额转移');
    await lockReceiptBalances(tx, [receiptId, transfer.sourceReceipt.id], [transfer.fromOrderId, transfer.toOrderId]);
    await requireOrder(tx, owners, transfer.fromOrderId);
    await requireOrder(tx, owners, transfer.toOrderId);
    if (transfer.state !== 'COMPLETED' || transfer.generatedReceipt.detailItems.length || transfer.generatedReceipt.funding
      || transfer.generatedReceipt.isMerged || transfer.generatedReceipt.orderId !== transfer.toOrderId
      || transfer.sourceReceipt.orderId !== transfer.fromOrderId
      || (!transfer.sourceDetailId && transfer.sourceReceipt.detailItems.length)) {
      throw issue(409, '该收据已被下游使用或尚未完成签名，不能撤销转移');
    }
    await tx.balanceTransfer.update({ where: { id: transfer.id }, data: { state: 'VOIDED', voidedAt: new Date() } });
    if (transfer.sourceReceipt.status === 'TRANSFERRED') {
      await tx.receipt.update({ where: { id: transfer.sourceReceipt.id }, data: {
        status: transfer.sourceDetailId ? transfer.generatedReceipt.status : transfer.sourceStatus ?? 'SR_Received',
      } });
    }
    const before = await updateOrderBalance(transfer.fromOrderId, tx, { actorId: actor.id, source: 'SIGNED_BALANCE_TRANSFER_VOID' });
    const after = await updateOrderBalance(transfer.toOrderId, tx, { actorId: actor.id, source: 'SIGNED_BALANCE_TRANSFER_VOID' });
    await transferAudit(tx, transfer.id, actor.id, 'balance-transfer.voided', {
      receiptId, amount: transfer.amount.toFixed(2), sourceBalance: before.computed, targetBalance: after.computed,
    });
    return { message: '余额转移已撤销', alreadyReversed: false };
  });
}
