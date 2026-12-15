'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import { submitSearchOnEnter } from '@/components/workspace/shared/search-key';
import type { MissingInvoiceDates } from '@/lib/invoice-date-filter';

export type InvoiceSearchCardProps = {
  search: string;
  tx: (zh: string, en: string) => string;
  onSearchChange: (value: string) => void;
  onSearchSubmit?: (value: string) => void;
  onReset: () => void;
  missingDates?: MissingInvoiceDates;
  onMissingDatesChange?: (filters: MissingInvoiceDates) => void;
  unverified?: number;
};

export function InvoiceSearchCard({ search, tx, onSearchChange, onSearchSubmit, onReset, missingDates, onMissingDatesChange, unverified = 0 }: InvoiceSearchCardProps) {
  return (
    <Card className="py-0">
      <CardContent className="grid grid-cols-[1fr_auto] gap-1 p-1.5 sm:p-3 @min-[635px]/workspace:grid-cols-[1fr_auto_auto]">
        <Input
          placeholder={tx('搜索 INV NO / ORDER', 'Search INV NO / ORDER')}
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          onKeyDown={(event) => submitSearchOnEnter(event, (value) => onSearchSubmit?.(value))}
        />
        {missingDates && <div className="col-span-full row-start-2 flex flex-wrap gap-1 @min-[635px]/workspace:col-span-1 @min-[635px]/workspace:row-auto [&_button]:px-2">
          <Button type="button" variant={missingDates.release ? 'secondary' : 'outline'} aria-pressed={missingDates.release}
            onClick={() => onMissingDatesChange?.({ ...missingDates, release: !missingDates.release })}>
            {tx('未填放单日期', 'Missing Release Date')}
          </Button>
          <Button type="button" variant={missingDates.ship ? 'secondary' : 'outline'} aria-pressed={missingDates.ship}
            onClick={() => onMissingDatesChange?.({ ...missingDates, ship: !missingDates.ship })}>
            {tx('未填发货日期', 'Missing Ship Date')}
          </Button>
        </div>}
        <div className="flex justify-end">
          <Button variant="outline" onClick={onReset}>
            {tx('重置筛选', 'Reset Filters')}
          </Button>
        </div>
        {unverified > 0 && <p role="status" className="text-sm text-muted-foreground lg:col-span-full">
          {tx(`另有 ${unverified} 张账单的来源日期未核实，不计入筛选结果。`,
            `${unverified} invoices have unverified source dates and are not included in these results.`)}
        </p>}
      </CardContent>
    </Card>
  );
}
