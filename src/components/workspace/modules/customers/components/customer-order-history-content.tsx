'use client';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ListPagination } from '@/components/workspace/modules/shared/list-pagination';
import { formatAppDate } from '@/lib/app-time';
import { formatOrderNameDisplay, formatUsdAmount } from '@/lib/display-format';
import { formatReceiptHistoryAmount, receiptHistoryStatusLabel, type ReceiptHistorySource } from '@/lib/receipt-history-labels';
import { HistoryPaymentSource } from '@/components/workspace/modules/shared/history-payment-source';
import { Loader2 } from 'lucide-react';
import { Fragment } from 'react';

export type CustomerOrderHistoryOrder = {
  id: string;
  pending?:boolean;
  transferredOut?:boolean;
  orderNo: string | null;
  invNo: string | null;
  amount: number;
  outstanding: number;
};

export type CustomerOrderHistoryReceipt = {
  id: string;
  receiptNo: string | null;
  pending?:boolean;
  orderNo: string | null;
  invNo: string | null;
  usd: number;
  status: string;
  displayStatus?: string;
  paymentSource?: ReceiptHistorySource;
  transferSourceReceiptNo?: string | null;
  originalReceiptAmount?: number;
  appliedToOrderAmount?: number;
  date: string | null;
  createdAt: string;
  boundInvNo?: string | null;
  imageUrl?: string | null;
  imageName?: string | null;
  creatorName?: string | null;
  creatorEmail?: string | null;
};

export type CustomerOrderHistoryPagination = {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
};

export type CustomerOrderHistory = {
  sourceDatesStale?: boolean;
  orders: CustomerOrderHistoryOrder[];
  orderPagination?: CustomerOrderHistoryPagination;
  receipts: CustomerOrderHistoryReceipt[];
  receiptPagination?: CustomerOrderHistoryPagination;
};

export type CustomerOrderHistoryContentProps = {
  loading: boolean;
  error: string;
  history: CustomerOrderHistory | null;
  tx: (zh: string, en: string) => string;
  orderPageSizeOptions: readonly number[];
  receiptPageSizeOptions: readonly number[];
  onOrderPreviousPage: () => void;
  onOrderNextPage: () => void;
  onOrderPageSizeChange: (pageSize: number) => void;
  onReceiptPreviousPage: () => void;
  onReceiptNextPage: () => void;
  onReceiptPageSizeChange: (pageSize: number) => void;
  onOpenReceiptImage?: (receipt: CustomerOrderHistoryReceipt) => void;
  sectionOrder?: 'orders-first' | 'receipts-first';
};

function money(value: number) {
  return formatUsdAmount(value || 0);
}

function OrderNoText({ value }: { value: string | null }) {
  const text = formatOrderNameDisplay(value);
  const parts = text.split('/');

  return parts.map((part, index) => (
    <Fragment key={`${part}-${index}`}>
      <span className="whitespace-nowrap">
        {part}{index < parts.length - 1 ? '/' : ''}
      </span>
      {index < parts.length - 1 && <wbr />}
    </Fragment>
  ));
}

type HistorySectionProps = {
  history: CustomerOrderHistory;
  loading: boolean;
  tx: CustomerOrderHistoryContentProps['tx'];
};

function HistoricalOrdersSection({
  history,
  loading,
  tx,
  pageSizeOptions,
  onPreviousPage,
  onNextPage,
  onPageSizeChange,
}: HistorySectionProps & {
  pageSizeOptions: readonly number[];
  onPreviousPage: () => void;
  onNextPage: () => void;
  onPageSizeChange: (pageSize: number) => void;
}) {
  return (
    <section className="flex min-w-0 max-w-full flex-col gap-3 md:h-full md:w-max">
      <h3 className="font-semibold">{tx('历史订单', 'Historical Orders')}</h3>
      <div className="max-w-full overflow-x-auto rounded-md border md:flex-1">
        <Table data-testid="customer-order-history-orders-table" className="md:w-max md:table-auto">
          <TableHeader>
            <TableRow>
              <TableHead className="min-w-[13ch]">ORDER</TableHead>
              <TableHead className="whitespace-nowrap">INV NO</TableHead>
              <TableHead className="whitespace-nowrap">AMOUNT</TableHead>
              <TableHead className="whitespace-nowrap">O/S</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {history.orders.map((order) => (
              <TableRow key={order.id}>
                <TableCell data-testid="customer-order-history-order-value" className="min-w-[13ch] font-medium"><OrderNoText value={order.orderNo} />{order.transferredOut && !order.pending && <span className="block text-xs">{tx('已转出','Transferred out')}</span>}{order.pending&&<span className="block text-xs font-medium text-amber-900 dark:text-amber-300">{tx('转移审批中','Pending approval')}</span>}</TableCell>
                <TableCell className="whitespace-nowrap">{order.invNo || '-'}</TableCell>
                <TableCell className="whitespace-nowrap">{money(order.amount)}</TableCell>
                <TableCell className={order.outstanding > 0 ? 'whitespace-nowrap text-red-600' : 'whitespace-nowrap'}>{money(order.outstanding)}</TableCell>
              </TableRow>
            ))}
            {history.orders.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="py-6 text-center text-muted-foreground">
                  {tx('暂无历史订单', 'No historical orders')}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {history.orderPagination && (
        <ListPagination
          idPrefix="customer-history-orders"
          tx={tx}
          currentPage={history.orderPagination.page}
          totalPages={history.orderPagination.totalPages}
          totalCount={history.orderPagination.totalItems}
          pageSize={history.orderPagination.pageSize}
          pageSizeOptions={pageSizeOptions}
          compact
          disabled={loading}
          onPreviousPage={onPreviousPage}
          onNextPage={onNextPage}
          onPageSizeChange={onPageSizeChange}
        />
      )}
    </section>
  );
}

function RecentReceiptsSection({
  history,
  loading,
  tx,
  pageSizeOptions,
  onPreviousPage,
  onNextPage,
  onPageSizeChange,
  onOpenReceiptImage,
}: HistorySectionProps & {
  pageSizeOptions: readonly number[];
  onPreviousPage: () => void;
  onNextPage: () => void;
  onPageSizeChange: (pageSize: number) => void;
  onOpenReceiptImage?: (receipt: CustomerOrderHistoryReceipt) => void;
}) {
  return (
    <section className="flex min-w-0 max-w-full flex-col gap-3 md:h-full md:w-max">
      <h3 className="font-semibold">{tx('最近收据', 'Recent Receipts')}</h3>
      <div className="max-w-full overflow-x-auto rounded-md border md:flex-1">
        <Table data-testid="customer-order-history-receipts-table" className="md:w-max md:table-auto">
          <TableHeader>
            <TableRow>
              <TableHead className="whitespace-nowrap">{tx('创建时间', 'Created At')}</TableHead>
              <TableHead className="min-w-[13ch]">ORDER</TableHead>
              <TableHead className="whitespace-nowrap">{tx('原票金额', 'Original Amount')}</TableHead>
              <TableHead className="whitespace-nowrap">{tx('有效抵扣', 'Applied Amount')}</TableHead>
              <TableHead className="whitespace-nowrap">{tx('状态', 'Status')}</TableHead>
              <TableHead className="whitespace-nowrap">Receipt</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {history.receipts.map((receipt) => (
              <TableRow key={receipt.id}>
                <TableCell className="whitespace-nowrap">{formatAppDate(receipt.createdAt)}</TableCell>
                <TableCell data-testid="customer-order-history-order-value" className="min-w-[13ch]"><OrderNoText value={receipt.orderNo} />{receipt.pending&&<span className="block text-xs font-medium text-amber-900 dark:text-amber-300">{tx('转移审批中','Pending approval')}</span>}</TableCell>
                <TableCell className="whitespace-nowrap">{formatReceiptHistoryAmount(receipt.originalReceiptAmount ?? receipt.usd)}</TableCell>
                <TableCell className="whitespace-nowrap">{formatReceiptHistoryAmount(receipt.appliedToOrderAmount)}</TableCell>
                <TableCell className="whitespace-nowrap">
                  <Badge variant="outline">{receiptHistoryStatusLabel(receipt.displayStatus || receipt.status, tx)}</Badge>
                  <HistoryPaymentSource source={receipt.paymentSource} receiptNo={receipt.transferSourceReceiptNo} tx={tx} />
                </TableCell>
                <TableCell className="whitespace-nowrap font-medium">
                  {receipt.imageUrl && onOpenReceiptImage ? (
                    <button
                      type="button"
                      className="text-blue-700 underline-offset-2 hover:underline"
                      onClick={() => onOpenReceiptImage(receipt)}
                    >
                      {receipt.receiptNo || '-'}
                    </button>
                  ) : receipt.receiptNo || '-'}
                </TableCell>
              </TableRow>
            ))}
            {history.receipts.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                  {tx('暂无最近收据', 'No recent receipts')}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {history.receiptPagination && (
        <ListPagination
          idPrefix="customer-history-receipts"
          tx={tx}
          currentPage={history.receiptPagination.page}
          totalPages={history.receiptPagination.totalPages}
          totalCount={history.receiptPagination.totalItems}
          pageSize={history.receiptPagination.pageSize}
          pageSizeOptions={pageSizeOptions}
          compact
          disabled={loading}
          onPreviousPage={onPreviousPage}
          onNextPage={onNextPage}
          onPageSizeChange={onPageSizeChange}
        />
      )}
    </section>
  );
}

export function CustomerOrderHistoryContent({
  loading,
  error,
  history,
  tx,
  orderPageSizeOptions,
  receiptPageSizeOptions,
  onOrderPreviousPage,
  onOrderNextPage,
  onOrderPageSizeChange,
  onReceiptPreviousPage,
  onReceiptNextPage,
  onReceiptPageSizeChange,
  onOpenReceiptImage,
  sectionOrder = 'orders-first',
}: CustomerOrderHistoryContentProps) {
  const showInitialLoading = loading && !history;
  const orderSection = history ? (
    <HistoricalOrdersSection
      key="orders"
      history={history}
      loading={loading}
      tx={tx}
      pageSizeOptions={orderPageSizeOptions}
      onPreviousPage={onOrderPreviousPage}
      onNextPage={onOrderNextPage}
      onPageSizeChange={onOrderPageSizeChange}
    />
  ) : null;
  const receiptSection = history ? (
    <RecentReceiptsSection
      key="receipts"
      history={history}
      loading={loading}
      tx={tx}
      pageSizeOptions={receiptPageSizeOptions}
      onPreviousPage={onReceiptPreviousPage}
      onNextPage={onReceiptNextPage}
      onPageSizeChange={onReceiptPageSizeChange}
      onOpenReceiptImage={onOpenReceiptImage}
    />
  ) : null;

  return (
    <div className="min-h-0">
      {history?.sourceDatesStale && <p role="status" className="text-sm text-muted-foreground">
        {tx('部分来源账单日期暂未核实，显示上次已知结果。', 'Some source invoice dates are unverified. Showing the last known results.')}
      </p>}
      {showInitialLoading && (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {tx('加载中...', 'Loading...')}
        </div>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {history && (
        <div data-testid="customer-order-history-scroll" className="min-w-0 max-w-full overflow-x-auto">
          <div data-testid="customer-order-history-grid" className="grid gap-4 md:min-h-[18rem] md:w-max md:min-w-full md:grid-cols-[max-content_max-content] md:items-stretch">
            {sectionOrder === 'receipts-first'
              ? [receiptSection, orderSection]
              : [orderSection, receiptSection]}
          </div>
        </div>
      )}
    </div>
  );
}
