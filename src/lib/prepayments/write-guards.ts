import { verifiedBuyer } from '../relocation/collection';
import {activeMoves,distribute} from '../relocation/portions';
import { Prisma } from '@prisma/client';
import type { DbTransactionClient } from '@/lib/transaction';
import { createApiError } from '@/lib/api-error';
import { updateOrderBalance, calculateLiveOrderBalance } from '@/lib/order-balance-service';
import { recordAuditEventInTransaction } from '@/lib/audit';
import { isAllocationWriteAuthorized } from './write-context';
import { poolNames, returnedCreditPrefix } from './sources';
import type { FinancialSnapshot } from './contract';

type Tx = DbTransactionClient;
const blocked = (message: string): never => { throw createApiError({ code: 'CONFLICT', status: 409, message }); };
const value = (data: Record<string, unknown>, key: string) => {
  const item = data[key]; return item && typeof item === 'object' && 'set' in item ? (item as { set: unknown }).set : item;
};
const same = (a: unknown, b: unknown) => a === b || (a != null && b != null && String(a) === String(b));

export async function guardPrepaymentCustomerRemoval(tx: Tx, ids: string[]) {
  if (!tx.receiptFunding || !ids.length) return;
  if (await tx.receiptFunding.count({ where: { originalCustomerId: { in: ids } } })
    || await tx.prepaymentCredit.count({ where: { customerId: { in: ids } } })) {
    blocked('This customer has prepayment funding history. Preserve the customer identity and reconcile the credit before removal.');
  }
}

export async function guardPrepaymentWrites(tx: Tx, model: 'order' | 'receipt', method: string, args: Record<string, unknown>, ids: string[]) {
  if (!tx.receiptFunding || isAllocationWriteAuthorized(tx)) return;
  const dataRows = (Array.isArray(args.data) ? args.data : [args.data, args.create, args.update].filter(Boolean)) as Array<Record<string, unknown>>;
  if (model === 'order') {
    const sensitive = method.startsWith('delete') || dataRows.some(row => ['amount', 'invoiceId', 'invoice', 'orderNo', 'customerId', 'customer'].some(key => Object.hasOwn(row, key)));
    if (sensitive && ids.length && await tx.order.count({ where: { id: { in: ids }, paymentAllocationMode: true } })) {
      blocked('This order uses allocated payments. Change its receivable through the invoice funding plan; do not use legacy merge, delete or balance transfer.');
    }
    // Global number/alias matches can reach a pool row without going through
    // the explicit pool-repair path. Never absorb a settled pool into a new bill.
    const merging = dataRows.some(row => 'invoiceId' in row || 'invoice' in row ||
      (row.amount && typeof row.amount === 'object' && 'increment' in row.amount));
    if (merging && ids.length && await tx.settlementAdjustment?.findFirst({
      where: { kind: 'LEGACY', orderId: { in: ids }, reversedAt: null }, select: { id: true },
    })) blocked('该定金已尾差结清，不能重新匹配 / Settled rounding cannot be matched again');
    return;
  }
  const rows = ids.length ? await tx.receipt.findMany({ where: { id: { in: ids } },
    include: { funding: { include: { credits: true, allocations: { where: { state: { in: ['APPLIED', 'RESERVED'] } } } } } },
  }) : [];
  for (const row of rows) {
    if (dataRows.some(d => 'order' in d || ('orderId' in d && !same(value(d, 'orderId'), row.orderId))) &&
        await tx.settlementAdjustment?.findFirst({
          where: { kind: 'LEGACY', receiptId: row.id, reversedAt: null }, select: { id: true },
        })) blocked('该定金已尾差结清，不能重新匹配 / Settled rounding cannot be matched again');
    if (!row.funding) continue;
    for (const data of dataRows.length ? dataRows : [{}]) {
      const changingIdentity = ['order', 'customer'].some(key => Object.hasOwn(data, key))
        || ['orderId', 'customerId'].some(key => Object.hasOwn(data, key) && !same(value(data, key), row[key as 'orderId' | 'customerId']));
      const changingAmount = Object.hasOwn(data, 'usd') && !same(value(data, 'usd'), row.usd);
      const becomingPending = Object.hasOwn(data, 'status') && value(data, 'status') === 'SIGNING_PENDING' && row.status !== 'SIGNING_PENDING';
      const removing = method.startsWith('delete');
      if (!(changingIdentity || changingAmount || becomingPending || removing)) continue;
      if (row.funding.credits.some(c => c.id.startsWith(returnedCreditPrefix))) {
        blocked('转移已驳回，请通过预付款池管理余额 / Preserve the receipt and manage returned credit in the deposit pool.');
      }
      if (row.funding.allocations.length || row.funding.credits.length !== 1) blocked('This receipt has allocated, reserved or transferred funds. Reconcile those uses before changing or deleting the receipt.');
      if (changingIdentity) blocked('Allocated-mode receipts keep their original identity. Transfer unused credit explicitly instead of rebinding the original receipt.');
      const pending = (value(data, 'status') ?? row.status) === 'SIGNING_PENDING';
      const next = removing || pending ? new Prisma.Decimal(0) : new Prisma.Decimal(String(value(data, 'usd') ?? row.usd));
      if (next.isNegative() || !next.isFinite()) blocked('Invalid receipt amount.');
      await tx.receiptFunding.update({ where: { id: row.funding.id }, data: { receivedAmount: next, active: !removing && !pending } });
      await tx.prepaymentCredit.update({ where: { id: row.funding.credits[0].id }, data: { amount: next } });
    }
  }
  const targetIds = new Set(rows.map(row => row.orderId).filter((id): id is string => Boolean(id)));
  for (const data of dataRows) {
    const orderId = value(data, 'orderId');
    if (typeof orderId === 'string') targetIds.add(orderId);
    const relation = data.order as { connect?: { id?: string } } | undefined;
    if (relation?.connect?.id) targetIds.add(relation.connect.id);
  }
  const monetary = method.startsWith('create') || method.startsWith('delete') || dataRows.some(row => ['usd', 'orderId', 'order', 'customerId', 'customer'].some(key => Object.hasOwn(row, key))
    || value(row, 'status') === 'SIGNING_PENDING' || rows.some(old => old.status === 'SIGNING_PENDING' && Object.hasOwn(row, 'status')));
  if (monetary && targetIds.size) {
    const receivingIds = new Set<string>();
    for (const data of dataRows) {
      const relation = data.order as { connect?: { id?: string }; disconnect?: boolean } | undefined;
      const rebind = Object.hasOwn(data, 'orderId') || Object.hasOwn(data, 'order');
      for (const old of rows.length ? rows : [{ orderId: null, status: null }]) {
        if (!method.startsWith('create') && !rebind
          && !(old.status === 'SIGNING_PENDING' && Object.hasOwn(data, 'status') && value(data, 'status') !== 'SIGNING_PENDING')) continue;
        const destination = Object.hasOwn(data, 'orderId') ? value(data, 'orderId')
          : relation ? relation.connect?.id : old.orderId;
        if (typeof destination === 'string') receivingIds.add(destination);
      }
    }
    if (receivingIds.size && await tx.order.count({ where: { id: { in: [...receivingIds] }, canceledAt: { not: null } } })) {
      blocked('This invoice group was canceled. Select an active order before receiving or finalizing a payment.');
    }
    const groups = await tx.mucontInvoiceGroup.findMany({ where: { orderId: { in: [...targetIds] } }, select: { invoiceBatchId: true } });
    if (groups.length && await tx.prepaymentPlan.findFirst({ where: { invoiceBatchId: { in: groups.map(row => row.invoiceBatchId) }, state: 'RESERVED' } })) {
      blocked('An invoice generation is using a frozen payment plan. Complete or cancel that generation before changing its receipts.');
    }
  }
}

export async function allocateNewReceipt(tx: Tx, receiptId: string) {
  if (!tx.receiptFunding || isAllocationWriteAuthorized(tx)) return;
  const receipt = await tx.receipt.findUnique({ where: { id: receiptId }, include: { funding: true,
    order: { include: { invoice: true, mucontGroup: true,relocations:activeMoves } }, generatedByBalanceTransfer: true } });
  if (!receipt?.order || receipt.generatedByBalanceTransfer) return;
  const buyer=verifiedBuyer(tx,receipt.orderId);
  const order=buyer?{...receipt.order,customerId:buyer.customerId}:receipt.order;
  const limit=buyer?Prisma.Decimal.max(0,buyer.balance):null;
  const split=buyer&&buyer.customerId!==receipt.order.customerId?distribute(order.relocations,buyer.customerId,Prisma.Decimal.min(receipt.usd, limit!)):null;
  async function attribute(allocationId:string|null,amount:Prisma.Decimal,relocationId?:string){
    await tx.orderPaymentAttribution.create({data:{orderId:order.id,customerId:order.customerId!,receiptId,allocationId,
      relocationId:relocationId ?? pendingExcess,kind:relocationId?'PAYMENT':'EXCESS',amount}});
  }
  // An excess is never a settlement. Keep its pending destination until the decision.
  const lastShare = split?.rows.at(-1)?.relocationId;
  const pendingExcess = split && order.relocations.findLast(m =>
    m.customerId===buyer?.customerId && !!m.pendingMode && (!lastShare || m.id===lastShare))?.id;
  // A closed snapshot is never a payment or an allocation. Keep the signed
  // buyer balance even if the payment is later returned or reassigned.
  if (buyer && receipt.status !== 'SIGNING_PENDING' && receipt.usd.gt(0) &&
      !await tx.orderPaymentAttribution.findFirst({where:{receiptId,kind:'BALANCE_AFTER'},select:{id:true}})) {
    await tx.orderPaymentAttribution.create({data:{
      orderId:order.id,receiptId,customerId:buyer.customerId,kind:'BALANCE_AFTER',
      amount:limit!.minus(receipt.usd),closedAt:new Date(),
    }});
  }
  if(!order.paymentAllocationMode){
    if(buyer&&receipt.status!=='SIGNING_PENDING'&&receipt.usd.gt(0)&&
      !await tx.orderPaymentAttribution.count({where:{receiptId,closedAt:null}})){
      for(const p of split?.rows||[])await attribute(null,p.amount,p.relocationId);
      const excess=receipt.usd.minus(limit!);
      if(excess.gt(0))await attribute(null,excess);
    }
    return;
  }
  async function allocate(fundingId:string,creditId:string,used:Prisma.Decimal){
    if(!used.gt(0))return;
    for(const p of split?.rows||[{amount:used,relocationId:undefined}]){
      const row=await tx.prepaymentAllocation.create({data:{fundingId,creditId,orderId:order.id,
        invoiceBatchId:order.mucontGroup?.invoiceBatchId,billingGroupId:order.mucontGroup?.billingGroupId,
        amount:p.amount,state:'APPLIED',appliedAt:receipt!.createdAt}});
      if(p.relocationId)await attribute(row.id,p.amount,p.relocationId);
    }
  }
  if (!order.customerId || (receipt.customerId && receipt.customerId !== order.customerId)) blocked('Receipt customer must agree with the allocated order.');
  // Recovery recreates the same receipt ID; reconnect its original root, including
  // pending signatures, rather than silently creating income a second time.
  const existing = await tx.receiptFunding.findUnique({ where: { originalReceiptId: receipt.id },
    include: { credits: true, allocations: { where: { state: { in: ['APPLIED', 'RESERVED'] } } } } });
  const active = receipt.status !== 'SIGNING_PENDING' && receipt.usd.gt(0);
  if (existing) {
    if (existing.receiptId === receipt.id && existing.active === active) return;
    if (existing.originalOrderId !== order.id || existing.originalCustomerId !== order.customerId
      || existing.credits.length !== 1 || existing.allocations.length) blocked('Restored receipt funding no longer matches its original unspent source.');
    const amount = active ? receipt.usd : new Prisma.Decimal(0);
    await tx.receiptFunding.update({ where: { id: existing.id }, data: { receiptId: receipt.id, active, receivedAmount: amount } });
    await tx.prepaymentCredit.update({ where: { id: existing.credits[0].id }, data: { amount } });
    const used = !active || poolNames.includes(order.invoice.invNo) ? new Prisma.Decimal(0)
      : Prisma.Decimal.min(amount, Prisma.Decimal.max(0, limit ?? await calculateLiveOrderBalance(order.id, tx)));
    await allocate(existing.id,existing.credits[0].id,used);
    await updateOrderBalance(order.id, tx, { actorId: receipt.createdBy, source: 'PREPAYMENT_RECEIPT_RESTORED' });
    await recordAuditEventInTransaction(tx, { action: 'PREPAYMENT_RECEIPT_RESTORED', actorId: receipt.createdBy,
      targetType: 'RECEIPT', targetId: receipt.id, metadata: { fundingId: existing.id, active, received: amount.toFixed(2), used: used.toFixed(2) } });
    return;
  }
  if (!active) return;
  const source = await tx.prepaymentSource.findUnique({ where: { orderId: order.id } });
  const originPlan = order.mucontGroup ? await tx.prepaymentPlan.findFirst({ where: {
    invoiceBatchId: order.mucontGroup.invoiceBatchId, state: 'APPLIED',
  }, orderBy: { version: 'desc' } }) : null;
  const originGroup = (originPlan?.snapshot as FinancialSnapshot | undefined)?.customers
    .find(group => group.billingGroupId === order.mucontGroup?.billingGroupId);
  const originSourceIds = originGroup?.orderRefs.flatMap(ref => ref.binding?.type === 'LEDGER_SOURCE' ? [ref.binding.id] : []) || [];
  const funding = await tx.receiptFunding.create({ data: { receiptId: receipt.id, originalReceiptId: receipt.id, originalOrderId: order.id,
    originalCustomerId: order.customerId!, receivedAmount: receipt.usd,
    receiptSnapshot: { receiptId: receipt.id, receiptNo: receipt.receiptNo, usd: receipt.usd.toFixed(2), orderId: order.id,
      customerId: receipt.customerId, createdAt: receipt.createdAt.toISOString(), createdBy: receipt.createdBy,
      originPlanId: originPlan?.id || null, originSourceIds } } });
  const credit = await tx.prepaymentCredit.create({ data: { fundingId: funding.id, sourceId: source?.id, customerId: order.customerId!, amount: receipt.usd,
    invoiceBatchId: order.mucontGroup?.invoiceBatchId, billingGroupId: order.mucontGroup?.billingGroupId } });
  const used = poolNames.includes(order.invoice.invNo) ? new Prisma.Decimal(0)
    : Prisma.Decimal.min(receipt.usd, Prisma.Decimal.max(0, limit ?? await calculateLiveOrderBalance(order.id, tx)));
  await allocate(funding.id,credit.id,used);
  await updateOrderBalance(order.id, tx, { actorId: receipt.createdBy, source: 'PREPAYMENT_RECEIPT_RECEIVED' });
  await recordAuditEventInTransaction(tx, { action: 'PREPAYMENT_RECEIPT_ALLOCATED', actorId: receipt.createdBy, targetType: 'RECEIPT', targetId: receipt.id,
    metadata: { fundingId: funding.id, orderId: order.id, received: receipt.usd.toFixed(2), used: used.toFixed(2), unused: receipt.usd.minus(used).toFixed(2) } });
}
