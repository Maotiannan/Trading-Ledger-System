import {customerAccessWhere} from '../customer-scope';
import type {CurrentUser} from '../request-auth';
import { db } from '@/lib/db';
import { buildReceiptVisibilityWhere } from '@/lib/resource-visibility';
import { addMoney, moneyToNumber, type MoneyInput } from '@/lib/money';
import { isReceiptIncludedInOrderBalance } from '@/lib/order-balance';
import { canReadReceiptHistoryImage, projectReceiptHistoryPayment, receiptHistoryTransferSelect, type ReceiptHistoryPaymentInput } from '@/lib/receipt-history-payment';

type ReceiptRow = {
  id: string; receiptNo: string | null; orderId: string | null; usd: MoneyInput; status: string;
  date: Date | null; createdAt: Date; payer: string | null; invNo: string | null; orderNo: string | null;
  imageUrl: string | null; imageName: string | null; funding: { id: string } | null;
} & Pick<ReceiptHistoryPaymentInput,'attributedPayments'| 'outgoingBalanceTransfers' | 'generatedByBalanceTransfer'>;
type AllocationRow = {
  orderId: string | null; state: string; amount: MoneyInput; appliedAt: Date | null;
  funding: { id: string; active: boolean; originalReceiptId: string; receipt: { status: string } | null };
};
type OrderPaymentRecord = Omit<ReceiptRow, 'funding' | 'orderId' | 'usd' | 'createdAt' | 'outgoingBalanceTransfers' | 'generatedByBalanceTransfer'>
  & Omit<ReturnType<typeof projectReceiptHistoryPayment>, 'originalReceiptAmount'> & {
    usd: number; createdAt: Date | null; originalReceiptAmount: number | null; sourceRestricted: boolean;
  };

export function projectOrderPaymentRecords(orderId: string, receipts: ReceiptRow[], allocations: AllocationRow[], ownerIds: readonly string[] = []) {
  const applied = new Map<string, { amount: number; fundingId: string; appliedAt: Date | null }>();
  for (const row of allocations) {
    if (row.orderId !== orderId || row.state !== 'APPLIED' || !row.funding.active || !row.funding.receipt
      || !isReceiptIncludedInOrderBalance(row.funding.receipt.status)) continue;
    const id = row.funding.originalReceiptId;
    const prior = applied.get(id);
    applied.set(id, { amount: moneyToNumber(addMoney([prior?.amount || 0, row.amount])), fundingId: row.funding.id,
      appliedAt: prior?.appliedAt && (!row.appliedAt || prior.appliedAt > row.appliedAt) ? prior.appliedAt : row.appliedAt });
  }
  const rows: OrderPaymentRecord[] = receipts.map((row) => {
    const allocated = applied.get(row.id);
    applied.delete(row.id);
    const payment = projectReceiptHistoryPayment(row, ownerIds, orderId, allocated?.amount);
    const {attributedPayments:_private, funding: _funding, orderId: _boundOrder, usd: _usd, outgoingBalanceTransfers: _outgoing,
      generatedByBalanceTransfer: transfer, ...receipt } = row;
    const visibleImage = canReadReceiptHistoryImage(transfer, ownerIds);
    return {
      ...receipt, ...payment, usd: payment.originalReceiptAmount, sourceRestricted: false,
      imageUrl: visibleImage ? receipt.imageUrl : null, imageName: visibleImage ? receipt.imageName : null,
      payer: payment.paymentSource === 'BALANCE_TRANSFER' && (!transfer || transfer.state === 'LEGACY') ? null : receipt.payer,
    };
  });
  // Target visibility permits its contribution, not the source payer, receipt or image.
  for (const row of applied.values()) rows.push({ id: `allocation:${row.fundingId}`, receiptNo: null, payer: null,
    usd: row.amount, originalReceiptAmount: null, appliedToOrderAmount: row.amount,
    status: 'APPLIED', date: null, createdAt: row.appliedAt, invNo: null, orderNo: null, imageUrl: null, imageName: null,
    paymentSource: 'ALLOCATION', displayStatus: 'APPLIED', cashInflowAmount: 0, transferSourceReceiptNo: null, sourceRestricted: true });
  return rows.sort((a, b) => new Date(b.date || b.createdAt || 0).getTime() - new Date(a.date || a.createdAt || 0).getTime()
    || a.id.localeCompare(b.id));
}

export async function loadOrderPaymentRecords(orderId: string, ownerIds: string[], user: CurrentUser) {
  const allocations = await db.prepaymentAllocation.findMany({ where: {
    orderId, state: 'APPLIED', funding: { active: true, receipt: { status: { not: 'SIGNING_PENDING' } } },
  }, select: { orderId: true, state: true, amount: true, appliedAt: true,
    funding: { select: { id: true, active: true, originalReceiptId: true, receipt: { select: { status: true } } } } } });
  const receipts = await db.receipt.findMany({ where: { AND: [buildReceiptVisibilityWhere(ownerIds),
    { OR: [{ orderId }, { id: { in: [...new Set(allocations.map(row => row.funding.originalReceiptId))] } }] }],
  }, select: { id: true, receiptNo: true, orderId: true, usd: true, status: true, date: true, createdAt: true,
    payer: true, invNo: true, orderNo: true, imageUrl: true, imageName: true, funding: { select: { id: true } }, ...receiptHistoryTransferSelect } });
  const moves=await db.orderRelocation?.findMany({where:{orderId,revokedAt:null,customer:await customerAccessWhere(user)},
    select:{pendingMode:true,customer:{select:{mark:true}},payments:{where:{closedAt:null},select:{receiptId:true,amount:true}}}});
  return projectOrderPaymentRecords(orderId, receipts, allocations, ownerIds).map(row=>{
    const assigned=(moves||[]).flatMap(m=>m.payments.filter(p=>p.receiptId===row.id).map(p=>({pending:!!m.pendingMode,mark:m.customer.mark,amount:p.amount.toFixed(2)})));
    return assigned.length?{...row,assigned}:row;
  });
}
