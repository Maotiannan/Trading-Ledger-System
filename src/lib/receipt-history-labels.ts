export type ReceiptHistorySource = 'DIRECT' | 'BALANCE_TRANSFER' | 'PREPAYMENT_FUNDING' | 'ALLOCATION';
type Translate = (zh: string, en: string) => string;
export { ledgerStatusLabel as receiptHistoryStatusLabel } from '@/lib/ledger-status-label';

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
