import type { ReceiptDestinationStatus } from '../hooks/use-receipt-forms';

export function ReceiptDestinationHint({ status, tx }: {
  status?: ReceiptDestinationStatus;
  tx: (zh: string, en: string) => string;
}) {
  if (!status || status === 'formal') return null;
  const message = status === 'checking' ? tx('正在核对单号和收款去向…', 'Checking the order number and payment destination…')
    : status === 'unassociated' ? tx(
      '此单号当前没有可见的正式账单。提交成功后，收据将进入待匹配池（Un_Associated）。请核对单号，若确为定金请勾选定金。',
      'No visible invoice matches this order number. If saved, the receipt will go to the unmatched pool (Un_Associated). Check the order number or select Deposit if this is a deposit.',
    ) : status === 'deposit-pool' ? tx(
      '此单号没有可见的正式账单，但已在定金池。提交成功后，收据仍会挂到该订单。请核对单号。',
      'This order has no visible formal invoice but is already in the deposit pool. If saved, the receipt will stay with this order. Check the order number.',
    ) : tx(
      '暂时无法预查收款去向，请核对单号或确认是否为定金。',
      'The payment destination could not be checked. Verify the order number and whether this is a deposit.',
    );
  return <p role="status" className={status === 'checking' ? 'text-sm text-muted-foreground'
    : 'rounded-md border border-amber-500/40 bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-100'}>{message}</p>;
}
