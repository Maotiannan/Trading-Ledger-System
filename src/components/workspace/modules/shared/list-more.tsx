import type { ReactNode } from 'react';
import { Ellipsis } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from '@/components/ui/sheet';

type Props = {
  label: string;
  title: string;
  description: string;
  children: ReactNode;
};

export function ListMore({ label, title, description, children }: Props) {
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button type="button" data-more variant="ghost" className="size-11 p-0" aria-label={label}>
          <Ellipsis className="size-5" />
        </Button>
      </SheetTrigger>
      <SheetContent side="bottom" className="max-h-[85dvh] gap-3 rounded-t-2xl p-5 pb-[max(1rem,env(safe-area-inset-bottom))] [overflow-wrap:anywhere] [&>button:last-child]:size-10 [&>button:last-child]:grid [&>button:last-child]:place-items-center">
        <SheetTitle className="pr-12">{title}</SheetTitle>
        <SheetDescription>{description}</SheetDescription>
        {children}
      </SheetContent>
    </Sheet>
  );
}

export function MoreFields({ fields }: { fields: [string, ReactNode][] }) {
  return (
    <dl className="divide-y text-sm">
      {fields.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-4 py-2.5">
          <dt className="shrink-0 text-muted-foreground">{label}</dt>
          <dd className="min-w-0 whitespace-pre-wrap text-right font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
