import type { Prisma } from '@prisma/client';
import { addMoney, moneyToNumber, type MoneyInput } from '@/lib/money';
import { effectiveReceiptAmount, type OrderBalanceReceiptInput } from '@/lib/order-balance';
import { receiptTransferAmountSelect } from '@/lib/prepayments/balance-select';
import type { ReceiptHistorySource } from '@/lib/receipt-history-labels';

export const receiptHistoryTransferSelect = {
  ...receiptTransferAmountSelect,
  attributedPayments:{where:{closedAt:null,kind:{in:['UNMATCHED','PENDING_RETURN','EXCESS']}},select:{amount:true,kind:true}},
  generatedByBalanceTransfer: { select: {
    state: true,
    sourceReceipt: { select: { receiptNo: true, createdBy: true, managedById: true } },
  } },
} satisfies Prisma.ReceiptSelect;

export const receiptHistoryPaymentSelect = {
  orderId: true,
  usd: true,
  status: true,
  ...receiptHistoryTransferSelect,
  funding: { select: { id: true, active: true, allocations: {
    where: { state: 'APPLIED' },
    select: { orderId: true, amount: true },
  } } },
} satisfies Prisma.ReceiptSelect;

export const voidedTransferReceiptWhere = {
  generatedByBalanceTransfer: { is: { state: 'VOIDED' } },
} satisfies Prisma.ReceiptWhereInput;

export type ReceiptHistoryPaymentInput = Omit<OrderBalanceReceiptInput, 'funding' | 'generatedByBalanceTransfer'> & {
  status: string;
  receiptNo?: string | null;
  orderId?: string | null;
  funding?: { id: string; active?: boolean; allocations?: { orderId: string | null; amount: MoneyInput }[] } | null;
  generatedByBalanceTransfer?: { state: string; sourceReceipt?: {
    receiptNo: string | null; createdBy: string; managedById: string | null;
  } | null } | null;
};

export function canReadTransferSource(
  source: { createdBy: string; managedById: string | null } | null | undefined,
  ownerIds: readonly string[],
) {
  return Boolean(source && ownerIds.includes(source.managedById || source.createdBy));
}

export function canReadReceiptHistoryImage(
  transfer: ReceiptHistoryPaymentInput['generatedByBalanceTransfer'],
  ownerIds: readonly string[],
) {
  // Signed transfer images carry the source receipt number in the printed motif.
  return !transfer || transfer.state === 'LEGACY' || canReadTransferSource(transfer.sourceReceipt, ownerIds);
}

export function projectReceiptHistoryPayment(
  row: ReceiptHistoryPaymentInput,
  ownerIds: readonly string[],
  orderId = row.orderId,
  appliedAllocation?: number,
) {
  const transfer = row.generatedByBalanceTransfer;
  const displayStatus = transfer?.state === 'VOIDED' ? 'VOIDED'
    : row.status === 'SIGNING_PENDING' ? 'SIGNING_PENDING'
      : row.status === 'TRANSFERRED' ? 'TRANSFERRED'
        : row.outgoingBalanceTransfers?.length ? 'PARTIALLY_TRANSFERRED' : row.status;
  const notPosted = displayStatus === 'VOIDED' || displayStatus === 'SIGNING_PENDING';
  const originalReceiptAmount = moneyToNumber(row.usd);
  // Historical TRANSFER- receipts may predate the generated-receipt relation.
  const paymentSource: ReceiptHistorySource = transfer || row.receiptNo?.startsWith('TRANSFER-') ? 'BALANCE_TRANSFER'
    : appliedAllocation !== undefined ? 'ALLOCATION' : row.funding ? 'PREPAYMENT_FUNDING' : 'DIRECT';
  const source = transfer?.sourceReceipt;
  // A visible target does not grant access to the transfer's source receipt.
  const transferSourceReceiptNo = canReadTransferSource(source, ownerIds) ? source?.receiptNo ?? null : null;
  const allocations = row.funding?.active && orderId
    ? row.funding.allocations?.filter(item => item.orderId === orderId) ?? [] : [];
  const allocatedToBoundOrder = moneyToNumber(addMoney(allocations.map(item => item.amount)));
  const appliedToOrderAmount = notPosted || displayStatus === 'TRANSFERRED' ? 0
    : appliedAllocation ?? (row.funding ? allocatedToBoundOrder
      : orderId && row.orderId === orderId ? effectiveReceiptAmount(row).minus(addMoney((row.attributedPayments||[]).filter(p=>!('kind' in p)||p.kind==='UNMATCHED'||p.kind==='PENDING_RETURN'||p.kind==='EXCESS').map(p=>p.amount))).toNumber() : 0);

  return {
    displayStatus, paymentSource, transferSourceReceiptNo,
    originalReceiptAmount, appliedToOrderAmount,
    cashInflowAmount: notPosted || paymentSource === 'BALANCE_TRANSFER' || paymentSource === 'ALLOCATION' ? 0 : originalReceiptAmount,
  };
}
