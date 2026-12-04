import type { Prisma, ReceiptStatus } from '@prisma/client';
import { createApiError } from '@/lib/api-error';
import type { DbTransactionClient as Tx } from '@/lib/transaction';

const activeStates = ['PENDING_SIGNATURE', 'COMPLETED'] as const;

export function transferConflict(message: string) {
  return createApiError({ code: 'CONFLICT', status: 409, message });
}

export async function protectTransferReceipt(tx: Pick<Tx, 'balanceTransfer'>, receiptId: string, allowPendingTarget = false) {
  const row = await tx.balanceTransfer.findFirst({ where: {
    OR: [
      { sourceReceiptId: receiptId, state: { in: [...activeStates] } },
      { generatedReceiptId: receiptId, state: { in: [...activeStates, 'VOIDED'] } },
    ],
  }, select: { sourceReceiptId: true, state: true } });
  if (row && !(allowPendingTarget && row.sourceReceiptId !== receiptId && row.state === 'PENDING_SIGNATURE')) {
    throw transferConflict('收据有关联的余额转移，请先处理该笔转移，不能直接编辑或删除');
  }
}

export async function protectTransferDetail(tx: Tx, detailId: string) {
  if (await tx.balanceTransfer.findFirst({ where: {
    sourceDetailId: detailId, state: { in: [...activeStates] },
  }, select: { id: true } })) {
    throw transferConflict('付款明细保留原始汇款记录，相关余额转移处理前不能改写或删除');
  }
}

export async function guardTransferReceiptWrites(tx: Tx, ids: string[], removing: boolean, data: Record<string, unknown>[]) {
  if (!ids.length || !(removing || data.some(row => [
    'usd', 'receiptNo', 'orderId', 'order', 'orderNo', 'customerId', 'customer', 'isDeposit', 'mergedToId', 'isMerged',
  ].some(key => Object.hasOwn(row, key))))) return;
  const edge = await tx.balanceTransfer.findFirst({ where: { OR: [
    { sourceReceiptId: { in: ids }, state: { in: [...activeStates] } },
    { generatedReceiptId: { in: ids }, state: { in: [...activeStates, 'VOIDED'] } },
  ] }, select: { id: true } });
  if (edge) throw transferConflict('余额转移相关收据不能重新归属、改金额或删除，请先处理原转移');
}

export async function syncDetailReceiptStatuses(tx: Tx, detailId: string, receiptIds: string[], status: ReceiptStatus) {
  if (!receiptIds.length) return;
  const inherited = await tx.balanceTransfer.findMany({ where: {
    sourceDetailId: detailId, sourceReceiptId: { in: receiptIds }, state: 'COMPLETED',
  }, select: { generatedReceiptId: true } });
  const ids = [...new Set([...receiptIds, ...inherited.flatMap(row => row.generatedReceiptId ? [row.generatedReceiptId] : [])])];
  await tx.receipt.updateMany({ where: {
    id: { in: ids }, status: { notIn: ['SIGNING_PENDING', 'TRANSFERRED'] },
  }, data: { status } });
}

export const detailReceiptTransferSelect = {
  outgoingBalanceTransfers: { where: { state: { in: [...activeStates] } }, select: { amount: true, state: true } },
  generatedByBalanceTransfer: { select: { sourceReceiptId: true, sourceDetailId: true, state: true } },
  detailItems: { select: { detailId: true } },
} satisfies Prisma.ReceiptSelect;

export function isBlockedForDetail(receipt: {
  status: string;
  outgoingBalanceTransfers?: readonly { state: string }[];
  generatedByBalanceTransfer?: { sourceReceiptId: string | null; sourceDetailId: string | null; state: string } | null;
  detailItems?: readonly { detailId: string }[];
}, editingDetailId?: string) {
  const edge = receipt.generatedByBalanceTransfer;
  const signedTransfer = Boolean(edge && edge.state !== 'LEGACY');
  const pending = receipt.outgoingBalanceTransfers?.some(row => row.state === 'PENDING_SIGNATURE') || false;
  const split = receipt.outgoingBalanceTransfers?.some(row => row.state === 'COMPLETED') || false;
  return receipt.status === 'SIGNING_PENDING' || receipt.status === 'TRANSFERRED'
    || Boolean(pending && !receipt.detailItems?.some(row => row.detailId === editingDetailId))
    || Boolean(signedTransfer && (edge?.sourceDetailId || edge?.state !== 'COMPLETED'))
    || Boolean((split || signedTransfer) && receipt.detailItems?.some(row => row.detailId !== editingDetailId));
}
