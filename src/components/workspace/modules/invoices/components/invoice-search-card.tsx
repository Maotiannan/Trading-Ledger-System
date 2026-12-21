'use client';

import { useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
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
  const [expanded, setExpanded] = useState(false);
  const active = Number(!!missingDates?.release) + Number(!!missingDates?.ship);
  return (
    <Card className="py-0">
      <CardContent className="grid grid-cols-[1fr_auto] gap-1 p-1.5 sm:p-3">
        <Input
          placeholder={tx('发票 / 别称 / 订单 / 柜号 / 客户', 'INV / Alias / Order / Container / Customer')}
          aria-label={tx('搜索发票号、别称、订单号、柜号、客户', 'Search INV NO, alias, order, container or customer')}
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          onKeyDown={(event) => submitSearchOnEnter(event, (value) => onSearchSubmit?.(value))}
        />
        {missingDates && <Button variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="@min-[700px]/workspace:hidden">
          <SlidersHorizontal className="size-4" />{tx('筛选', 'Filters')}{active > 0 && ' (' + active + ')'}
        </Button>}
        <div className={`col-span-full flex-wrap gap-1 @min-[700px]/workspace:flex @min-[700px]/workspace:col-span-1 [&_button]:px-2 ${expanded || !missingDates ? 'flex' : 'hidden'}`}>
          {missingDates && <>
            <Button type="button" variant={missingDates.release ? 'secondary' : 'outline'} aria-pressed={missingDates.release}
              onClick={() => onMissingDatesChange?.({ ...missingDates, release: !missingDates.release })}>
              {tx('未填放单日期', 'Missing Release Date')}
            </Button>
            <Button type="button" variant={missingDates.ship ? 'secondary' : 'outline'} aria-pressed={missingDates.ship}
              onClick={() => onMissingDatesChange?.({ ...missingDates, ship: !missingDates.ship })}>
              {tx('未填发货日期', 'Missing Ship Date')}
            </Button>
          </>}
          <Button variant="outline" onClick={onReset}>
            {tx('重置筛选', 'Reset Filters')}
          </Button>
        </div>
        {unverified > 0 && <p role="status" className="text-sm text-muted-foreground col-span-full">
          {tx(`另有 ${unverified} 张账单的来源日期未核实，不计入筛选结果。`,
            `${unverified} invoices have unverified source dates and are not included in these results.`)}
        </p>}
      </CardContent>
    </Card>
  );
}
