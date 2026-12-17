import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, type LucideIcon } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';

type Props = {
  title: string;
  icon: LucideIcon;
  pending: number | null;
  alert?: string;
  children: ReactNode;
};

export function ApprovalSection({ title, icon: Icon, pending, alert, children }: Props) {
  const id = useId();
  const [manual, setManual] = useState<boolean>();
  const expanded = manual ?? (pending !== null && pending > 0);
  return (
    <Card className="min-w-0 gap-0 overflow-hidden py-0">
      <h3>
        <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setManual(!expanded)}
          className="flex w-full items-center gap-3 px-4 py-4 text-left font-semibold hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6 sm:text-lg">
          <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">{title}</span>
          <span className={'min-w-7 rounded-full px-2 py-0.5 text-center text-sm tabular-nums ' +
            (pending ? 'bg-amber-100 text-amber-900 dark:bg-amber-400 dark:text-amber-950' : 'bg-muted text-muted-foreground')}>
            {pending ?? '—'}
          </span>
          <ChevronDown aria-hidden className={expanded ? 'size-5 rotate-180' : 'size-5'} />
        </button>
      </h3>
      {alert && <p role="alert" className="px-4 pb-3 text-sm text-destructive">{alert}</p>}
      <CardContent id={id} hidden={!expanded} className="border-t p-0">{children}</CardContent>
    </Card>
  );
}
