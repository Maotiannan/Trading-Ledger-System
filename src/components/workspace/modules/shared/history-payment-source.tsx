import { receiptHistorySourceLabel } from '@/lib/receipt-history-labels';

export function HistoryPaymentSource({ source, receiptNo, tx }: {
  source: unknown;
  receiptNo: unknown;
  tx: (zh: string, en: string) => string;
}) {
  if (source !== 'DIRECT' && source !== 'BALANCE_TRANSFER' && source !== 'PREPAYMENT_FUNDING' && source !== 'ALLOCATION') return null;
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      {receiptHistorySourceLabel(source, tx)}
      {source === 'BALANCE_TRANSFER' && typeof receiptNo === 'string' && receiptNo && (
        <div>{tx('来源收据', 'Transferred from')} {receiptNo}</div>
      )}
    </div>
  );
}
