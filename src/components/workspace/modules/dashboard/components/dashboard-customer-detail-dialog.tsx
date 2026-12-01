'use client';
import { customerOutstandingStatementLabels } from '@/lib/customer-outstanding-statement-labels';

import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  CustomerOrderHistoryContent,
  type CustomerOrderHistoryContentProps,
} from '@/components/workspace/modules/customers/components/customer-order-history-content';
import { OrderPaymentHistoryDialog } from '@/components/workspace/modules/invoices/components/order-payment-history-dialog';
import { formatOrderNameDisplay, formatTransitDate, formatUsdAmount } from '@/lib/display-format';
import { formatAppDate } from '@/lib/app-time';
import type {
  DashboardCustomerOutstanding,
  DashboardCustomerOutstandingOrder,
} from '@/lib/dashboard-customer-outstanding';
import { downloadCustomerOutstandingStatement } from '@/lib/customer-outstanding-export-image';
import { Download, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { apiCall } from '@/components/workspace/api/client';
import { transitDatesBatchSize, type TransitDates } from '@/lib/dashboard-transit-dates';

type StatementLanguage = 'en' | 'fr';

export type DashboardCustomerDetailDialogProps = {
  open: boolean;
  customerId: string | null;
  title: string;
  customerMark?: string;
  outstanding: DashboardCustomerOutstanding | null;
  historyProps: CustomerOrderHistoryContentProps;
  unboundMessage: string;
  tx: (zh: string, en: string) => string;
  onOpenChange: (open: boolean) => void;
};

type OutstandingSectionProps = {
  orders: DashboardCustomerOutstandingOrder[];
  subtotal: number;
  tx: DashboardCustomerDetailDialogProps['tx'];
  onOpenOrder: (order: DashboardCustomerOutstandingOrder) => void;
};

function OutstandingSection({
  kind, orders, subtotal, tx, onOpenOrder, dates, datesUnavailable,
}: OutstandingSectionProps & {
  kind: 'released' | 'in-transit';
  dates?: Map<string, TransitDates>;
  datesUnavailable?: boolean;
}) {
  const released = kind === 'released';
  const title = released ? tx('已放单', 'Released') : tx('运输中', 'In Transit');

  return (
    <section data-customer-detail-section={kind} className="rounded-md border">
      <div className="flex flex-col gap-2 border-b bg-muted/40 p-3 sm:flex-row sm:items-center sm:justify-between">
        <Badge
          variant="outline"
          className={released
            ? 'w-fit border-green-300 bg-green-50 text-green-800'
            : 'w-fit border-amber-300 bg-amber-50 text-amber-800'}
        >
          {title}
        </Badge>
        <span className="font-semibold text-red-600">
          {tx(`小计：${formatUsdAmount(subtotal)}`, `Subtotal: ${formatUsdAmount(subtotal)}`)}
        </span>
      </div>
      {datesUnavailable && <p role="status" className="px-3 pt-2 text-sm text-muted-foreground">
        {tx('暂时无法读取船期', 'Shipping dates are temporarily unavailable.')}
      </p>}
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>ORDER NO</TableHead>
              <TableHead>INV NO</TableHead>
              {released ? <TableHead>{tx('天数', 'Days')}</TableHead> : null}
              <TableHead>{tx('余额', 'Balance')}</TableHead>
              {!released && <>
                <TableHead title={tx('预计到港日', 'Estimated arrival date')}>ETA</TableHead>
                <TableHead title={tx('离港日', 'Departure date')}>Departure</TableHead>
              </>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {orders.map((order) => (
              <TableRow key={order.orderId}>
                <TableCell className="font-medium">
                  <button
                    type="button"
                    className="text-left text-blue-700 underline-offset-2 hover:underline"
                    onClick={() => onOpenOrder(order)}
                  >
                    {formatOrderNameDisplay(order.orderNo)}
                  </button>
                </TableCell>
                <TableCell>{order.invNo}</TableCell>
                {released ? <TableCell>{order.daysSinceRelease ?? '-'}</TableCell> : null}
                <TableCell className="font-medium text-red-600">{formatUsdAmount(order.outstanding)}</TableCell>
                {!released && <>
                  <TableCell>{formatTransitDate(dates?.get(order.invNo)?.estimatedArrivalDate)}</TableCell>
                  <TableCell>{formatTransitDate(dates?.get(order.invNo)?.departureDate)}</TableCell>
                </>}
              </TableRow>
            ))}
            {orders.length === 0 ? (
              <TableRow>
                <TableCell colSpan={released ? 4 : 5} className="py-6 text-center text-muted-foreground">
                  {released
                    ? tx('暂无已放单未付清订单', 'No released unpaid orders')
                    : tx('暂无运输中未付清订单', 'No in-transit unpaid orders')}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}

function useTransitDates(invoiceNumbersKey: string) {
  const [lookup, setLookup] = useState<{ key: string; dates: Map<string, TransitDates>; failed: boolean }>();

  useEffect(() => {
    const numbers: string[] = JSON.parse(invoiceNumbersKey);
    const controller = new AbortController();
    async function load() {
      const result = new Map<string, TransitDates>();
      let failed = false;
      for (let i = 0; i < numbers.length; i += transitDatesBatchSize) {
        try {
          const response = await apiCall('dashboard/transit-dates', {
            method: 'POST', signal: controller.signal,
            body: JSON.stringify({ invoiceNos: numbers.slice(i, i + transitDatesBatchSize) }),
          });
          for (const item of response.data as TransitDates[]) result.set(item.invoiceNo, item);
        } catch {
          failed = true;
        }
        if (controller.signal.aborted) return;
      }
      setLookup({ key: invoiceNumbersKey, dates: result, failed });
    }
    void load();
    return () => controller.abort();
  }, [invoiceNumbersKey]);

  return lookup?.key === invoiceNumbersKey ? lookup : undefined;
}

export function DashboardCustomerDetailDialog({
  open,
  customerId,
  title,
  customerMark,
  outstanding,
  historyProps,
  unboundMessage,
  tx,
  onOpenChange,
}: DashboardCustomerDetailDialogProps) {
  const [exporting, setExporting] = useState(false);
  const [languageDialogOpen, setLanguageDialogOpen] = useState(false);
  const [paymentOrder, setPaymentOrder] = useState<DashboardCustomerOutstandingOrder | null>(null);
  const releasedOrders = outstanding?.orders.filter((order) => order.statusGroup === 'RELEASED') ?? [];
  const inTransitOrders = outstanding?.orders.filter((order) => order.statusGroup === 'IN_TRANSIT') ?? [];

  const invoiceNumbersKey = JSON.stringify(open ? [...new Set(inTransitOrders.map(order => order.invNo))].sort() : []);
  const transit = useTransitDates(invoiceNumbersKey);
  const datesLoading = inTransitOrders.length > 0 && !transit;

  const exportStatement = async (language: StatementLanguage) => {
    if (!outstanding || datesLoading) return;
    setLanguageDialogOpen(false);
    setExporting(true);
    try {
      await downloadCustomerOutstandingStatement({
        customerMark: customerMark || title,
        statementDate: formatAppDate(new Date()),
        outstanding,
        transitDates: transit?.dates ?? new Map(),
        labels: customerOutstandingStatementLabels(language),
      });
    } catch {
      window.alert(tx('图片导出失败，请稍后重试。', 'Image export failed. Please try again later.'));
    } finally {
      setExporting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="dashboard-customer-detail-dialog"
        className="flex max-h-[calc(100dvh-1rem)] w-[calc(100vw-1rem)] max-w-6xl flex-col p-4 sm:p-6 md:max-w-[calc(100vw-2rem)]"
      >
        <DialogHeader>
          <DialogTitle className="flex flex-col gap-1 break-words sm:flex-row sm:items-center sm:justify-between">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate">{formatOrderNameDisplay(title) || '-'}</span>
            {outstanding ? (
              <button
                type="button"
                aria-label={tx('下载客户欠款图片', 'Download outstanding statement')}
                title={tx('下载客户欠款图片', 'Download outstanding statement')}
                className="inline-flex shrink-0 items-center justify-center rounded-md p-1.5 text-blue-700 hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={exporting}
                onClick={() => setLanguageDialogOpen(true)}
              >
                {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              </button>
            ) : null}
          </span>
            <span className="text-sm font-semibold text-red-600">
              {tx('未付总计', 'Total Unpaid')}: {formatUsdAmount(outstanding?.totalOutstanding ?? 0)}
            </span>
          </DialogTitle>
          <DialogDescription>
            {tx('客户欠款、历史订单和最近付款记录', 'Customer outstanding, historical orders, and recent payments.')}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          <OutstandingSection
            kind="released"
            orders={releasedOrders}
            subtotal={outstanding?.statusSubtotals.released ?? 0}
            tx={tx}
            onOpenOrder={setPaymentOrder}
          />
          <OutstandingSection
            kind="in-transit"
            dates={transit?.dates}
            datesUnavailable={transit?.failed}
            orders={inTransitOrders}
            subtotal={outstanding?.statusSubtotals.inTransit ?? 0}
            tx={tx}
            onOpenOrder={setPaymentOrder}
          />
          {customerId ? (
            <section data-customer-detail-section="history">
              <CustomerOrderHistoryContent {...historyProps} sectionOrder="receipts-first" />
            </section>
          ) : (
            <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              {unboundMessage}
            </p>
          )}
        </div>
      </DialogContent>
      <Dialog open={languageDialogOpen} onOpenChange={setLanguageDialogOpen}>
        <DialogContent className="w-[calc(100vw-2rem)] max-w-sm">
          <DialogHeader>
            <DialogTitle>{tx('选择图片语言', 'Choose statement language')}</DialogTitle>
            <DialogDescription>{tx('请选择要生成的客户欠款图片语言。', 'Choose the language for the customer outstanding statement.')}</DialogDescription>
          </DialogHeader>
          {datesLoading && <p role="status" className="text-sm text-muted-foreground">
            {tx('正在读取船期…', 'Loading shipping dates…')}
          </p>}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              className="rounded-md border px-4 py-3 text-sm font-semibold hover:bg-muted"
              onClick={() => void exportStatement('en')}
              disabled={exporting || datesLoading}
            >
              English
            </button>
            <button
              type="button"
              className="rounded-md border px-4 py-3 text-sm font-semibold hover:bg-muted"
              onClick={() => void exportStatement('fr')}
              disabled={exporting || datesLoading}
            >
              Français
            </button>
          </div>
        </DialogContent>
      </Dialog>
      {open && paymentOrder && <OrderPaymentHistoryDialog key={paymentOrder.orderId} orderId={paymentOrder.orderId}
        title={formatOrderNameDisplay(paymentOrder.orderNo)} tx={tx} onClose={() => setPaymentOrder(null)} />}
    </Dialog>
  );
}
