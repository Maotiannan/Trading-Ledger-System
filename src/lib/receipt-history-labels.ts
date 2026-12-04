export type ReceiptHistorySource = 'DIRECT' | 'BALANCE_TRANSFER' | 'PREPAYMENT_FUNDING' | 'ALLOCATION';
type Translate = (zh: string, en: string) => string;

const statusLabels: Record<string, [string, string]> = {
  SIGNING_PENDING: ['待签名', 'Pending signature'],
  VOIDED: ['已作废', 'Voided'],
  PARTIALLY_TRANSFERRED: ['部分已转移', 'Partially transferred'],
  TRANSFERRED: ['已全额转移', 'Fully transferred'],
  SR_Received: ['已登记收款', 'Receipt recorded'],
  Waiting_SWIFT: ['待水单', 'Waiting for SWIFT'],
  Bank_Transfer: ['银行转账中', 'Bank transfer'],
  RECEIVED: ['已签收', 'Received'],
  APPLIED: ['已抵扣', 'Applied'],
};

export function receiptHistoryStatusLabel(status: string, tx: Translate) {
  const label = statusLabels[status];
  return label ? tx(...label) : status || '-';
}

export function receiptHistorySourceLabel(source: ReceiptHistorySource, tx: Translate) {
  switch (source) {
    case 'BALANCE_TRANSFER': return tx('内部余额转移', 'Internal balance transfer');
    case 'PREPAYMENT_FUNDING': return tx('预付款原收据', 'Prepayment receipt');
    case 'ALLOCATION': return tx('预付款抵扣', 'Prepayment allocation');
    default: return tx('直接来款', 'Direct receipt');
  }
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export function formatReceiptHistoryAmount(value: unknown) {
  return value != null && Number.isFinite(Number(value)) ? usd.format(Number(value)) : '-';
}
