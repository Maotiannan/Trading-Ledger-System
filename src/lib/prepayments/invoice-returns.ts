import {protectedOrders} from '../relocation/collection';
import { Prisma, type Order } from '@prisma/client';
import { createApiError } from '@/lib/api-error';
import { invoicePayloadHash } from '@/lib/integrations/mucont-invoice-contract';
import { ensureDepositPoolInvoice, ensureSystemPoolInvoice } from '@/lib/matching';
import { normalizeOrderIdentifier } from '@/lib/order-name-kernel';
import { buildOrderNoWithAliases } from '@/lib/order-alias';
import { syncOrderAliases } from '@/lib/order-alias-db';
import { updateOrderBalance } from '@/lib/order-balance-service';
import type { DbTransactionClient as Tx } from '@/lib/transaction';
import { authorizeAllocationWrite } from './write-context';

const zero = new Prisma.Decimal(0);
const sum = (rows: Prisma.Decimal[]) => rows.reduce((a, b) => a.plus(b), zero);
const invalid = () => createApiError({ code: 'CONFLICT', status: 409, message: '资金关联已变化，请刷新后重新核对' });

// Called under the financial mutex and invoice/order locks, on both preview and commit.
// Only a use of a credit is reversed. Never reverse the transfer that created that credit.
export async function planInvoiceReturns(tx: Tx, orders: Order[], owners: string[], batch?: string, customerOwners = owners) {
  // Previously withdrawn groups keep their audit, receipts and released allocations.
  const active = orders.filter(o => !o.canceledAt);
  const byId = new Map(active.map(order => [order.id, order]));
  const ids = { in: [...byId.keys()] };
  if(await protectedOrders(tx,ids.in)||await tx.orderRelocationRequest?.count({where:{orderId:ids,status:'PENDING'}}))return null;
  if (await tx.balanceTransfer.count({ where: { OR: [{ fromOrderId: ids }, { toOrderId: ids }] } })) return null;
  const history = await tx.prepaymentAllocation.findMany({
    where: { OR: [{ orderId: ids }, ...(batch ? [{ invoiceBatchId: batch, state: { not: 'RELEASED' } }] : [])] },
    orderBy: { id: 'asc' }, select: { id: true, orderId: true, state: true, amount: true, creditId: true,
      invoiceBatchId: true, billingGroupId: true, fundingId: true,
      credit: { select: { fundingId: true, customerId: true, amount: true, sourceId: true, updatedAt: true,
        allocations: { where: { state: { in: ['APPLIED','RESERVED'] } }, orderBy: { id: 'asc' },
          select: { id: true, amount: true, state: true } } } },
      funding: { select: { originalReceiptId: true, originalCustomerId: true, receivedAmount: true, active: true,
        receipt: { select: { id: true, receiptNo: true, usd: true, status: true, customerId: true, createdBy: true,
          managedById: true, updatedAt: true, generatedByBalanceTransfer: { select: { id: true } } } } } },
    },
  });
  const groups = batch ? await tx.mucontInvoiceGroup.findMany({ where: { invoiceBatchId: batch } }) : [];
  const allocations = history.filter(a => a.state !== 'RELEASED');
  for (const a of allocations) {
    const order = a.orderId && byId.get(a.orderId);
    const receipt = a.funding.receipt;
    if (!order || a.state !== 'APPLIED' || !a.amount.gt(0) || !a.funding.active || !receipt ||
        (a.invoiceBatchId && a.invoiceBatchId !== batch) ||
        (a.billingGroupId && !groups.some(g => g.orderId === order.id && g.billingGroupId === a.billingGroupId)) ||
        receipt.id !== a.funding.originalReceiptId || ['SIGNING_PENDING', 'TRANSFERRED'].includes(receipt.status) ||
        !receipt.usd.eq(a.funding.receivedAmount) || receipt.generatedByBalanceTransfer || receipt.receiptNo?.startsWith('TRANSFER-') ||
        (receipt.customerId && receipt.customerId !== a.funding.originalCustomerId) ||
        !owners.includes(receipt.managedById ?? receipt.createdBy) ||
        a.credit.fundingId !== a.fundingId || a.credit.customerId !== order.customerId ||
        sum(a.credit.allocations.map(row => row.amount)).gt(a.credit.amount)) return null;
  }
  const receipts = await tx.receipt.findMany({
    where: { OR: [{ orderId: ids }, { mergedToId: ids }] }, orderBy: { id: 'asc' },
    select: { id: true, orderId: true, orderNo: true, receiptNo: true, customerId: true, managedById: true,
      createdBy: true, createdAt: true, updatedAt: true, status: true, isDeposit: true, mergedToId: true, usd: true,
      generatedByBalanceTransfer: { select: { id: true } }, funding: { select: { id: true, active: true, originalReceiptId: true, originalCustomerId: true, receivedAmount: true } } },
  });
  for (const r of receipts) {
    const order = r.orderId && byId.get(r.orderId);
    if (!order || !owners.includes(r.managedById ?? r.createdBy) || order.canceledAt ||
        (r.customerId && r.customerId !== order.customerId) || (r.mergedToId && r.mergedToId !== order.id) ||
        r.generatedByBalanceTransfer || r.receiptNo?.startsWith('TRANSFER-') || !r.usd.gt(0) ||
        ['SIGNING_PENDING', 'TRANSFERRED'].includes(r.status) ||
        (r.funding && (!r.funding.active || r.funding.originalReceiptId !== r.id ||
          r.funding.originalCustomerId !== order.customerId || !r.funding.receivedAmount.eq(r.usd)))) return null;
  }
  const receiptIds = { in: [...new Set([...receipts.map(r => r.id), ...allocations.map(a => a.funding.originalReceiptId)])] };
  const customerIds = [...new Set([...active.map(row => row.customerId), ...allocations.map(a => a.funding.originalCustomerId)]
    .filter((id): id is string => Boolean(id)))];
  if (customerIds.length) {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM Customer WHERE id IN (${Prisma.join(customerIds)}) LOCK IN SHARE MODE`);
    if (await tx.customer.count({ where: { id: { in: customerIds }, ownerId: { in: customerOwners } } }) !== customerIds.length) return null;
  }
  if (receiptIds.in.length) await tx.$queryRaw(Prisma.sql`SELECT id FROM Receipt WHERE id IN (${Prisma.join(receiptIds.in)}) ORDER BY id FOR UPDATE`);
  const detailIds = { in: (await tx.detailItem.findMany({ where: { receiptId: receiptIds }, select: { detailId: true } })).map(r => r.detailId) };
  if (detailIds.in.length) await tx.$queryRaw(Prisma.sql`SELECT id FROM Detail WHERE id IN (${Prisma.join(detailIds.in)}) ORDER BY id FOR UPDATE`);
  if (receiptIds.in.length && (
    await tx.detailEditRequest.count({ where: { detailId: detailIds, status: 'PENDING' } }) ||
    await tx.deletionRequest.count({ where: { targetType: 'DETAIL', targetId: detailIds, status: 'PENDING' } }) ||
    await tx.balanceTransfer.count({ where: { sourceReceiptId: receiptIds } }) ||
    await tx.deletionRequest.count({ where: { targetType: 'RECEIPT', targetId: receiptIds, status: 'PENDING' } }) ||
    await tx.receiptEditRequest.count({ where: { receiptId: receiptIds, status: 'PENDING' } }) ||
    await tx.prepaymentAllocation.count({ where: { state: 'RESERVED', funding: { originalReceiptId: receiptIds } } })
  )) return null;

  const direct = receipts.filter(r => !r.funding);
  const sources = await tx.prepaymentSource.findMany({ where: { orderId: ids } });
  const sourcesByOrder = new Map(sources.map(source => [source.orderId, source]));
  const targets = [];
  for (const order of active) {
    const rows = direct.filter(r => r.orderId === order.id);
    const source = sourcesByOrder.get(order.id) ?? null;
    if (source && source.customerId !== order.customerId) return null;
    if (!rows.length) {
      if (source) targets.push({ orderId: order.id, source, pool: null, mixed: false });
      continue;
    }
    if (order.billingKey) return null;
    const mixed = rows.some(r => r.isDeposit) && rows.some(r => !r.isDeposit);
    if (mixed && !order.customerId) return null;
    const aliases = buildOrderNoWithAliases(order.orderNo).aliasNos;
    const matches = await tx.order.findMany({ where: { id: { not: order.id }, billingKey: '', canceledAt: null,
      OR: [{ orderNo: order.orderNo }, { aliases: { some: { aliasNo: { in: aliases } } } }] },
      include: { invoice: { select: { invNo: true } } }, take: 2 });
    const pool = matches[0] ?? null;
    const poolName = rows.every(r => r.isDeposit) ? 'DEPOSIT_POOL' : 'Un_Associated';
    if (matches.length > 1 || (pool && (pool.orderNo !== order.orderNo || pool.invoice.invNo !== poolName ||
        pool.customerId !== order.customerId || (pool.managedById ?? pool.createdBy) !== (order.managedById ?? order.createdBy) ||
        pool.paymentAllocationMode || !pool.amount.isZero()))) return null;
    const known = order.customerId ? await tx.prepaymentSource.findUnique({ where: { customerId_normalizedOrderNo: {
      customerId: order.customerId, normalizedOrderNo: normalizeOrderIdentifier(order.orderNo) } } }) : null;
    if (known && known.orderId && known.orderId !== order.id && known.orderId !== pool?.id) return null;
    if (known && source && known.id !== source.id) return null;
    if (pool && await tx.prepaymentSource.count({ where: { orderId: pool.id, NOT: { id: known?.id ?? '' } } })) return null;
    targets.push({ orderId: order.id, source: source ?? known, pool, mixed });
  }
  const released = allocations.map(a => ({ allocationId: a.id, orderId: a.orderId!, creditId: a.creditId,
    receiptId: a.funding.originalReceiptId, amount: a.amount.toFixed(2) }));
  const moved = direct.map(r => ({ receiptId: r.id, orderId: r.orderId!, amount: r.usd.toFixed(2),
    pool: r.isDeposit ? 'DEPOSIT_POOL' : 'Un_Associated' }));
  const deposit = sum(allocations.map(a => a.amount)).plus(sum(direct.filter(r => r.isDeposit).map(r => r.usd)));
  const ordinary = sum(direct.filter(r => !r.isDeposit).map(r => r.usd));
  const summary = { depositReturnAmount: deposit.toFixed(2), unassociatedReturnAmount: ordinary.toFixed(2) };
  const retainHistory = history.length > 0 || receipts.some(r => r.funding) || targets.some(t => t.mixed);
  // Serialize Decimal and Date values before the wire canonicalizer walks objects.
  const revision = invoicePayloadHash(JSON.parse(JSON.stringify({ released, moved, receipts, history, targets })));
  return { summary, revision, direct, targets, retainHistory, audit: { released, moved, ...summary },
    hasHistory: Boolean(receipts.length || history.length || targets.length || active.some(row => row.paymentAllocationMode)) };
}

export type ReturnPlan = NonNullable<Awaited<ReturnType<typeof planInvoiceReturns>>>;

export async function applyInvoiceReturns(tx: Tx, orders: Order[], plan: ReturnPlan, actorId: string) {
  authorizeAllocationWrite(tx);
  const released = plan.audit.released;
  if (released.length) {
    const result = await tx.prepaymentAllocation.updateMany({
      where: { id: { in: released.map(a => a.allocationId) }, state: 'APPLIED' },
      data: { state: 'RELEASED', releasedAt: new Date() },
    });
    if (result.count !== released.length) throw invalid();
  }
  const touched = orders.filter(row => !row.canceledAt).map(row => row.id);
  for (const { orderId, source, pool, mixed } of plan.targets) {
    const order = orders.find(row => row.id === orderId)!;
    const direct = plan.direct.filter(r => r.orderId === order.id);
    if (!direct.length) {
      if (source) await tx.prepaymentSource.update({ where: { id: source.id }, data: { orderId: null } });
      continue;
    }
    const depositOnly = direct.every(r => r.isDeposit);
    // A legacy order number must resolve to one live row. In a mixed payment
    // keep the ordinary receipts there and expose deposits through credit lots.
    const invoiceId = depositOnly ? await ensureDepositPoolInvoice(actorId, tx) : await ensureSystemPoolInvoice(actorId, tx);
    const owner = order.managedById ?? order.createdBy ?? actorId;
    const destination = pool ?? await tx.order.create({ data: {
      invoiceId, orderNo: order.orderNo, tokens: order.tokens, createdBy: order.createdBy ?? owner, managedById: order.managedById,
      customerId: order.customerId, customerName: order.customerName, customerMark: order.customerMark,
      customerPhone: order.customerPhone, customerCity: order.customerCity, needsCustomerFix: order.needsCustomerFix, amount: 0,
    } });
    const boundSource = source ? await tx.prepaymentSource.update({ where: { id: source.id }, data: { orderId: destination.id } })
      : mixed ? await tx.prepaymentSource.create({ data: { orderId: destination.id, customerId: order.customerId!,
        originalOrderNo: order.orderNo, normalizedOrderNo: normalizeOrderIdentifier(order.orderNo) } }) : null;
    if (mixed) for (const r of direct.filter(row => row.isDeposit)) {
      const funding = await tx.receiptFunding.create({ data: {
        receiptId: r.id, originalReceiptId: r.id, originalOrderId: order.id,
        originalCustomerId: order.customerId!, receivedAmount: r.usd,
        receiptSnapshot: { receiptId: r.id, receiptNo: r.receiptNo, orderId: order.id, customerId: order.customerId,
          createdAt: r.createdAt.toISOString(), createdBy: r.createdBy, usd: r.usd.toFixed(2) },
      } });
      await tx.prepaymentCredit.create({ data: { fundingId: funding.id, customerId: order.customerId!,
        sourceId: boundSource!.id, amount: r.usd } });
    }
    await tx.orderAlias.deleteMany({ where: { orderId: order.id } });
    const synced = await syncOrderAliases(tx, destination.id, order.orderNo);
    if (synced !== new Set(buildOrderNoWithAliases(order.orderNo).aliasNos).size) throw invalid();
    const ids = direct.filter(r => r.isDeposit === depositOnly).map(r => r.id);
    const moved = await tx.receipt.updateMany({ where: { id: { in: ids }, orderId: order.id, funding: null },
      data: { orderId: destination.id, invNo: null, isMerged: false, mergedToId: null } });
    if (moved.count !== ids.length) throw invalid();
    await updateOrderBalance(destination.id, tx, { actorId, source: 'INVOICE_PAYMENT_RETURN' });
    touched.push(destination.id);
  }
  return touched;
}
