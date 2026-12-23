// Reused by every balance reader; original receipt amounts remain intact for
// income/history views while only applied contributions affect an invoice.
export const receiptTransferAmountSelect = {
  outgoingBalanceTransfers: { where: { state: 'COMPLETED' }, select: { amount: true } },
  generatedByBalanceTransfer: { select: { state: true } },
} as const;
export const receiptBalanceSelect = {
  attributedPayments: { where: { closedAt: null, kind: { in: ['UNMATCHED','PENDING_RETURN','EXCESS'] as string[] } }, select: { amount: true } },
  usd: true, status: true, funding: { select: { id: true } }, ...receiptTransferAmountSelect,
} as const;
export const paymentAllocationsSelect = {
  where: { state: 'APPLIED' },
  select: { amount: true, appliedAt: true,
    funding: { select: { active: true, originalReceiptId: true,
      receipt: { select: { id: true, usd: true, status: true, createdAt: true } } } } },
} as const;
