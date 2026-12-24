import { formatUsdAmount } from '@/lib/display-format';
import type { ReturnHistory } from '@/lib/relocation/return-history';

export function ReturnedDeposit({
  event,
  tx,
}: {
  event: ReturnHistory;
  tx: (zh: string, en: string) => string;
}) {
  return (
    <span className="block max-w-60 whitespace-normal break-words text-xs font-medium text-teal-900 dark:text-teal-200">
      {tx('转移驳回，已转入预付款池', 'Relocation rejected. Returned to deposit pool')}{' '}
      {formatUsdAmount(event.amount)}
      {Number(event.transferred) > 0 && (
        <span className="block">
          {tx('后续转出', 'Transferred since')} {formatUsdAmount(event.transferred)}
          {event.orders.length > 0 && ' · ' + event.orders.join(', ')}
        </span>
      )}
    </span>
  );
}
