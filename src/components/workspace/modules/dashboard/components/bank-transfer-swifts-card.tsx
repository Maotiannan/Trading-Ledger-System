'use client';

import { useEffect, useState } from 'react';
import { Eye } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { apiCall, getDisplayImageUrl } from '@/components/workspace/shared';
import { SwiftImagePreviewDialog } from '@/components/workspace/modules/swifts/components/swift-image-preview-dialog';
import { formatAppDate } from '@/lib/app-time';
import type { DashboardBankTransferSwifts } from '@/lib/dashboard-bank-transfer-swifts';
import { DashboardCardPagination } from './dashboard-card-pagination';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function BankTransferSwiftsCard({ tx }: { tx: (zh: string, en: string) => string }) {
  const [query, setQuery] = useState({ page: 1 });
  const [response, setResponse] = useState<{ query: typeof query; data: DashboardBankTransferSwifts | null }>();
  const [image, setImage] = useState<{ url: string; name: string } | null>(null);
  const settled = response?.query === query ? response : undefined;
  const data = settled?.data;

  useEffect(() => {
    const controller = new AbortController();
    const accept = (data: DashboardBankTransferSwifts | null) => {
      if (!controller.signal.aborted) setResponse({ query, data });
    };
    void apiCall('dashboard?action=bank-transfer-swifts&page=' + query.page, { signal: controller.signal }).then(
      (result) => accept(result.success ? result.data as DashboardBankTransferSwifts : null),
      () => accept(null),
    );
    return () => controller.abort();
  }, [query]);

  return (
    <Card className="col-span-full min-w-0" data-testid="dashboard-bank-transfer-swifts">
      <CardHeader>
        <CardTitle>{tx('银行转账中 SWIFT', 'SWIFT in Bank Transfer')}</CardTitle>
        {data && (
          <CardDescription>
            {data.pagination.totalItems} {tx('笔', 'transfers')} · {usd.format(data.totalAmount)}
            {' · '}{tx('含异常，非已签收金额', 'Includes flagged transfers; not confirmed received')}
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="[&>[data-slot=table-container]]:max-h-72">
        {!settled && <p role="status" className="text-sm text-muted-foreground">{tx('正在加载水单…', 'Loading SWIFT transfers…')}</p>}
        {settled && !data && (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
            {tx('无法加载银行转账中的水单。', 'Could not load SWIFT transfers.')}
            <Button size="sm" variant="outline" onClick={() => setQuery({ page: query.page })}>{tx('重试', 'Retry')}</Button>
          </div>
        )}
        {data && data.items.length === 0 && (
          <p className="text-sm text-muted-foreground">{tx('暂无银行转账中的水单。', 'No SWIFT transfers in progress.')}</p>
        )}
        {data && data.items.length > 0 && (
          <Table className="min-w-[31rem]">
            <TableHeader className="sticky top-0 z-10 bg-card">
              <TableRow>
                <TableHead>{tx('汇款日期', 'Transfer Date')}</TableHead>
                <TableHead>{tx('汇款金额', 'Amount')}</TableHead>
                <TableHead>{tx('汇款人', 'Sender')}</TableHead>
                <TableHead>{tx('状态', 'Status')}</TableHead>
                <TableHead>{tx('水单预览', 'Preview')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.items.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>{formatAppDate(row.date)}</TableCell>
                  <TableCell className="tabular-nums">{usd.format(row.amount)}</TableCell>
                  <TableCell className="min-w-24 whitespace-normal [overflow-wrap:anywhere]">{row.senderName || '-'}</TableCell>
                  <TableCell className="whitespace-normal">
                    {row.hasError ? (
                      <>
                        <Badge variant="destructive">{tx('异常', 'Flagged')}</Badge>
                        {row.errorMessage && <p className="max-w-xs text-xs text-muted-foreground [overflow-wrap:anywhere]">{row.errorMessage}</p>}
                      </>
                    ) : tx('转账中', 'In transfer')}
                  </TableCell>
                  <TableCell>
                    {row.imageUrl ? (
                      <Button type="button" variant="ghost" size="icon" aria-label={tx('预览水单', 'Preview SWIFT')} onClick={() => setImage({
                        url: getDisplayImageUrl(row.imageUrl!),
                        name: row.imageName || tx('水单附件', 'SWIFT attachment'),
                      })}><Eye aria-hidden /></Button>
                    ) : '-'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {data && data.pagination.totalPages > 1 && (
          <DashboardCardPagination
            {...data.pagination}
            tx={tx}
            onPrevious={() => setQuery({ page: data.pagination.page - 1 })}
            onNext={() => setQuery({ page: data.pagination.page + 1 })}
          />
        )}
      </CardContent>
      {image && <SwiftImagePreviewDialog image={image} tx={tx} onOpenChange={(open) => { if (!open) setImage(null); }} />}
    </Card>
  );
}
