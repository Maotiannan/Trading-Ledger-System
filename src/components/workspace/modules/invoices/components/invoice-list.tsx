'use client';

import { RelocationAction } from './relocation-action';
import styles from '../../shared/compact-list.module.css';

import { SYSTEM_POOL_INVOICE_NOS } from '@/lib/payment-type-classifier';
import { activePoolRowCount } from '@/lib/prepayments/pool-types';

import type { CustomerCandidate } from '@/components/workspace/shared';
import type { Invoice, Order } from '@/lib/store';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { MoneyInput } from '@/components/workspace/modules/shared/money-input';
import { formatOrderNameDisplay, formatLedgerUsd } from '@/lib/display-format';
import { Loader2, Plus, Trash2, ArrowRight, ChevronDown, ChevronRight, Pencil } from 'lucide-react';
import type { BranchAdminOption, TransferFromOrder } from '../types';
import { SheetClose } from '@/components/ui/sheet';
import { formatAppDate } from '@/lib/app-time';
import { ListMore, MoreFields } from '../../shared/list-more';
import { useInvoiceSourceActions } from './invoice-source-actions';
import { InvoiceCancellationAction } from "./invoice-cancellation-action";
import { InvoiceRenameAction } from './invoice-rename-action';
import { DepositPoolTable } from './deposit-pool-table';

export type InvoiceListProps = {
  invoices: Invoice[];
  expandedInvoices: Set<string>;
  isManager: boolean;
  isAdmin: boolean;
  addingOrderToInvoice: string | null;
  branchAdminOptions: BranchAdminOption[];
  branchAdminLoading: boolean;
  assigningInvoiceId: string | null;
  invoiceBranchAdminSelections: Record<string, string>;
  newOrderNo: string;
  newOrderAmount: string;
  newOrderCustomerMark: string;
  newOrderCustomerId: string;
  newOrderCustomerCandidates: CustomerCandidate[];
  addError: string;
  editingInvoiceDateId: string | null;
  editingInvoiceShipDate: string;
  editingInvoiceReleaseDate: string;
  invoiceDateSaving: boolean;
  submitting: boolean;
  tx: (zh: string, en: string) => string;
  onToggleInvoice: (invoiceId: string) => void;
  onOpenInvoiceDateEditor: (invoiceId: string, currentShipDate?: string | null, currentReleaseDate?: string | null) => void;
  onInvoiceBranchAdminSelect: (invoiceId: string, targetAdminId: string) => void;
  onAssignInvoiceBranchAdmin: (invoiceId: string) => void;
  onEditingInvoiceShipDateChange: (value: string) => void;
  onEditingInvoiceReleaseDateChange: (value: string) => void;
  onClearInvoiceDates: () => void;
  onSaveInvoiceDates: () => void;
  onCancelInvoiceDateEditor: () => void;
  onStartAddOrder: (invoiceId: string) => void;
  onNewOrderNoChange: (value: string) => void;
  onNewOrderAmountChange: (value: string) => void;
  onNewOrderCustomerMarkChange: (value: string) => void;
  onNewOrderCustomerSelect: (customerId: string) => void;
  onSubmitAddOrder: () => void;
  onCancelAddOrder: () => void;
  onOpenOrderHistory: (orderId: string, orderNo: string) => void;
  onOpenTransfer: (order: TransferFromOrder) => void;
  onOpenEditOrder: (invoiceId: string, invoiceInvNo: string, order: Order, sourceLinked: boolean) => void;
  canDelete: boolean;
  onDeleteInvoice: (invoice: Invoice) => void;
  onDeleteOrder: (orderId: string, invoice: Invoice, orderNo: string) => void;
  onSourceChanged?: () => void | Promise<void>;
};

function entryCount(invoice: Invoice, tx: InvoiceListProps['tx']) {
  const n = invoice.depositPool ? activePoolRowCount(invoice.depositPool.rows) : invoice.orders.length;
  return tx(n + ' 个条目', n + (n === 1 ? ' item' : ' items'));
}

const sheetButtons = "flex flex-wrap gap-2 [&_button]:min-h-11 [&_button]:h-auto [&_button]:grow [&_button]:whitespace-normal";

function InvoiceControls({ invoice, isAdmin, isManager, tx, onSourceChanged, onOpenInvoiceDateEditor, mobileDelete }:
  Pick<InvoiceListProps, 'isAdmin' | 'isManager' | 'tx' | 'onSourceChanged' | 'onOpenInvoiceDateEditor'> &
  { invoice: Invoice; mobileDelete: React.ReactNode }) {
  // Keep the resync request identity and busy state across sheet dismissal and resizing.
  const sourceActions = useInvoiceSourceActions({ invoice, tx, onChanged: onSourceChanged });
  const rename = (mobile: boolean) => <InvoiceRenameAction mobile={mobile} invoice={invoice} isAdmin={isAdmin} tx={tx} onChanged={onSourceChanged} />;
  return <>
    <div className={styles.desktop + " flex items-center gap-1"}>
      {rename(false)}
      {sourceActions?.(false)}
    </div>
    <div className={styles.invoiceMore}>
      <ListMore label={tx('更多操作', 'More actions') + ' ' + invoice.invNo} title={invoice.invNo}
        description={invoice.depositPool ? tx('定金池', 'Deposit pool') : tx('总金额', 'Total') + ' · ' + formatLedgerUsd(invoice.invAmount)}>
        <MoreFields fields={[
          ...(invoice.alias ? [[tx('别称', 'Alias'), invoice.alias] as [string, string]] : []),
          [tx('发货日期', 'Ship date'), formatAppDate(invoice.shipDate)],
          [tx('放单日期', 'Release date'), formatAppDate(invoice.releaseDate)],
          [invoice.depositPool ? tx('可用余额', 'Available') : tx('未收金额', 'Outstanding'), formatLedgerUsd(invoice.depositPool?.availableTotal ?? invoice.invBalance)],
          ...(invoice.source ? [
            [tx('预计到港', 'ETA'), formatAppDate(invoice.estimatedArrivalDate)],
            ...(invoice.source.containerNo ? [[tx('集装箱号', 'Container No.'), invoice.source.containerNo]] : []),
            [tx('信保', 'Credit insurance'), invoice.source.creditInsurance || '-'],
          ] as [string, string][] : []),
        ]} />
        <div className={sheetButtons}>
          {isManager && !invoice.source && <SheetClose asChild>
            <Button variant="outline" onClick={() => onOpenInvoiceDateEditor(invoice.id, invoice.shipDate, invoice.releaseDate)}>
              <Pencil />{tx('编辑日期', 'Edit Dates')}
            </Button>
          </SheetClose>}
          {rename(true)}
          {sourceActions?.(true)}
          {mobileDelete}
        </div>
      </ListMore>
    </div>
  </>;
}

export function InvoiceList({
  invoices,
  expandedInvoices,
  isManager,
  isAdmin,
  addingOrderToInvoice,
  branchAdminOptions,
  branchAdminLoading,
  assigningInvoiceId,
  invoiceBranchAdminSelections,
  newOrderNo,
  newOrderAmount,
  newOrderCustomerMark,
  newOrderCustomerId,
  newOrderCustomerCandidates,
  addError,
  editingInvoiceDateId,
  editingInvoiceShipDate,
  editingInvoiceReleaseDate,
  invoiceDateSaving,
  submitting,
  tx,
  onToggleInvoice,
  onOpenInvoiceDateEditor,
  onInvoiceBranchAdminSelect,
  onAssignInvoiceBranchAdmin,
  onEditingInvoiceShipDateChange,
  onEditingInvoiceReleaseDateChange,
  onClearInvoiceDates,
  onSaveInvoiceDates,
  onCancelInvoiceDateEditor,
  onStartAddOrder,
  onNewOrderNoChange,
  onNewOrderAmountChange,
  onNewOrderCustomerMarkChange,
  onNewOrderCustomerSelect,
  onSubmitAddOrder,
  onCancelAddOrder,
  onOpenOrderHistory,
  onOpenTransfer,
  onOpenEditOrder,
  canDelete,
  onDeleteInvoice,
  onDeleteOrder,
  onSourceChanged,
}: InvoiceListProps) {
  if (invoices.length === 0) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-gray-500">
          {tx('暂无账单', 'No invoices')}
        </CardContent>
      </Card>
    );
  }

  function deleteButton(invoice: Invoice, order?: Order, mobile = false) {
    if (!canDelete) return null;
    if (!order && invoice.source?.revision) return <InvoiceCancellationAction mobile={mobile} invoice={invoice} tx={tx} disabled={submitting} onChanged={onSourceChanged} />;
    const reason = invoice.source ? tx('请在 MuCont 来源端处理该账单', 'Manage this invoice in MuCont')
      : SYSTEM_POOL_INVOICE_NOS.has(invoice.invNo) || invoice.depositPool ? tx('系统池不能删除', 'System pools cannot be deleted')
      : !invoice.deleteRevision ? tx('无法管理完整账单，不能删除', 'Full invoice management access required') : '';
    const label = order ? tx(`删除订单 ${order.orderNo}`, `Delete order ${order.orderNo}`)
      : tx(`删除整张账单 ${invoice.invNo}`, `Delete entire invoice ${invoice.invNo}`);
    const button = (
      <Button type="button" variant={mobile ? 'outline' : 'ghost'} size="sm" disabled={submitting} aria-disabled={!!reason || submitting}
        title={reason || label} aria-label={reason ? label + ' · ' + reason : label}
        className={`${mobile ? '' : order ? 'size-10 p-0' : 'absolute right-1 top-0 size-10'} ${reason ? 'text-muted-foreground' : 'text-red-700 hover:text-red-800'}`}
        onClick={() => {
          if (reason) return alert(reason);
          if (order) onDeleteOrder(order.id, invoice, order.orderNo);
          else onDeleteInvoice(invoice);
        }}>
        <Trash2 className={order ? "size-[18px]" : "size-4"} />
        {mobile && (order ? tx('删除订单', 'Delete order') : tx('删除整张账单', 'Delete invoice'))}
      </Button>
    );
    return mobile && !reason ? <SheetClose asChild>{button}</SheetClose> : button;
  }

  function orderActions(invoice: Invoice, order: Order, mobile: boolean) {
    const closeOnAction = (button: React.ReactElement) => mobile ? <SheetClose asChild>{button}</SheetClose> : button;
    return <>
      {!SYSTEM_POOL_INVOICE_NOS.has(invoice.invNo) && !!order.customerId && !order.needsCustomerFix &&
        <RelocationAction mobile={mobile} tx={tx} orderId={order.id} onChanged={onSourceChanged} />}
      {isManager && <>
        {order.orderBalance < 0 && closeOnAction(
          <Button size="sm" variant="ghost" className="text-blue-600" title={tx('转移多付金额', 'Transfer Overpayment')}
            onClick={() => onOpenTransfer({ id: order.id, orderNo: order.orderNo, balance: order.orderBalance })}>
            <ArrowRight className="size-4" />{mobile && tx('转移多付', 'Transfer overpayment')}
          </Button>
        )}
        {(!invoice.source || invoice.source.revision) && closeOnAction(
          <Button aria-label={tx('编辑', 'Edit')} title={tx('编辑', 'Edit')} className={mobile ? undefined : 'size-10 p-0'}
            size="sm" variant={mobile ? 'outline' : 'ghost'} onClick={() => onOpenEditOrder(invoice.id, invoice.invNo, order, Boolean(invoice.source))}>
            <Pencil className="size-[18px]" />{mobile && tx('编辑', 'Edit')}
          </Button>
        )}
        {deleteButton(invoice, order, mobile)}
      </>}
    </>;
  }

  return (
    <div className={styles.invoices + " space-y-1 @min-[1120px]/workspace:space-y-4"}>
      {invoices.some(i=>i.orders.some(o=>o.returnedUnmatched))&&<details className="rounded-lg border p-3">
        <summary className="cursor-pointer font-medium">{tx('未匹配池 · 转移撤销退回','Unmatched · Returned from Relocation')}</summary>
        {invoices.flatMap(i=>i.orders.filter(o=>o.returnedUnmatched).map(o=><div key={o.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
         <span>{i.invNo} · {o.orderNo} · ${o.returnedUnmatched}</span>
         <RelocationAction tx={tx} orderId={o.id} onChanged={onSourceChanged}/>
        </div>))}
      </details>}
      {invoices.map((invoice) => (
        <Card key={invoice.id} data-record={invoice.id} className="min-w-0 gap-1 py-1 [overflow-wrap:anywhere] @min-[1120px]/workspace:py-5">
          <CardHeader className={styles.invoiceHead + " " + (canDelete ? "relative block pl-3 pr-12 @min-[1120px]/workspace:pl-6" : "block px-3 @min-[1120px]/workspace:px-6")}>
            <div className={styles.desktop}>{deleteButton(invoice)}</div>
            <div className={styles.invoiceGrid + " flex items-center justify-between gap-1"}>
              <div className="min-w-0">
                  <CardTitle className="flex flex-wrap items-center gap-1 text-sm sm:text-base">
                    <button type="button" className={(invoice.alias ? styles.aliasTitle : '') + " flex min-h-10 min-w-0 flex-1 items-center gap-1 text-left"}
                      aria-expanded={expandedInvoices.has(invoice.id)} onClick={() => onToggleInvoice(invoice.id)}>
                      {expandedInvoices.has(invoice.id) ? <ChevronDown className="size-4 shrink-0" /> : <ChevronRight className="size-4 shrink-0" />}
                      <span className="flex min-w-0 items-baseline @min-[1120px]/workspace:block">
                        <span className="max-w-full shrink-0">{invoice.invNo}</span>
                        {invoice.alias && <span className="min-w-0 truncate font-normal @min-[1120px]/workspace:whitespace-normal" title={invoice.alias}>（{invoice.alias}）</span>}
                      </span>
                      <span className={styles.sourceTag + " text-xs font-normal text-muted-foreground"}>{invoice.source ? 'MuCont' : invoice.depositPool ? tx('定金池', 'Pool') : null}</span>
                      <span className={styles.entries}>{entryCount(invoice, tx)}</span>
                    </button>
                    <InvoiceControls invoice={invoice} tx={tx} isAdmin={isAdmin} isManager={isManager}
                      onSourceChanged={onSourceChanged} onOpenInvoiceDateEditor={onOpenInvoiceDateEditor}
                      mobileDelete={deleteButton(invoice, undefined, true)} />
                  </CardTitle>
                  <CardDescription>
                    <div className="flex flex-wrap items-center gap-x-2 text-[13px]">
                      <span className={styles.desktop}>{entryCount(invoice, tx)}</span>
                      {editingInvoiceDateId === invoice.id ? (
                        <div className="col-span-full flex flex-wrap items-center gap-2 pr-10 @min-[1120px]/workspace:pr-0" onClick={(event) => event.stopPropagation()}>
                          <span>{tx('发货', 'SHIP')}</span>
                          <Input
                            type="date" aria-label={tx('发货日期', 'Ship date')}
                            value={editingInvoiceShipDate}
                            onChange={(event) => onEditingInvoiceShipDateChange(event.target.value)}
                            className="h-8 w-[150px]"
                          />
                          <span>{tx('放货', 'RELEASE')}</span>
                          <Input
                            type="date" aria-label={tx('放单日期', 'Release date')}
                            value={editingInvoiceReleaseDate}
                            onChange={(event) => onEditingInvoiceReleaseDateChange(event.target.value)}
                            className="h-8 w-[150px]"
                          />
                          <Button size="sm" variant="outline" onClick={onClearInvoiceDates}>
                            {tx('清空', 'Clear')}
                          </Button>
                          <Button size="sm" onClick={onSaveInvoiceDates} disabled={invoiceDateSaving}>
                            {invoiceDateSaving && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
                            {tx('保存', 'Save')}
                          </Button>
                          <Button size="sm" variant="outline" onClick={onCancelInvoiceDateEditor} disabled={invoiceDateSaving}>
                            {tx('取消', 'Cancel')}
                          </Button>
                        </div>
                      ) : (
                        <div className={styles.invoiceDates}>
                          <span>{tx('发货', 'Ship')} {formatAppDate(invoice.shipDate)}</span>
                          <span>{tx('放单', 'Release')} {formatAppDate(invoice.releaseDate)}</span>
                          {invoice.source && <>
                            <span className={styles.desktop}>{tx('预计到港', 'ETA')}: {formatAppDate(invoice.estimatedArrivalDate)}</span>
                            {invoice.source.containerNo && <span className={styles.desktop}>{tx('集装箱号', 'Container No.')}: {invoice.source.containerNo}</span>}
                            {invoice.source.creditInsurance && <span className={styles.desktop}>{tx('信保', 'Credit insurance')}: {invoice.source.creditInsurance}</span>}
                            {invoice.source.metadataStale && <span role="status">{tx('来源资料暂未更新，显示上次成功内容', 'Source unavailable; showing last successful data')}</span>}
                          </>}
                          {isManager && !invoice.source && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={(event) => {
                                event.stopPropagation();
                                onOpenInvoiceDateEditor(invoice.id, invoice.shipDate, invoice.releaseDate);
                              }}
                              className={styles.desktop + " h-9 w-9 px-1 sm:w-auto"}
                            >
                              <Pencil className="h-3.5 w-3.5" /><span className="sr-only sm:not-sr-only">{tx('编辑日期', 'Edit Dates')}</span>
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  </CardDescription>
              </div>
              <div className={styles.invoiceAmounts + " flex shrink-0 flex-wrap items-center justify-end gap-x-3 text-sm tabular-nums"}>
                <div className="flex flex-wrap items-baseline gap-x-1 text-right sm:block">
                  <div className={invoice.depositPool ? "text-muted-foreground" : styles.desktop + " text-gray-500"}>{invoice.depositPool ? tx('预留 / 冻结', 'Reserved / Held') : tx('总金额', 'Total Amount')}</div>
                  <div className="font-semibold">{invoice.depositPool ? `${formatLedgerUsd(invoice.depositPool.reservedTotal)} / ${formatLedgerUsd(invoice.depositPool.heldTotal)}` : formatLedgerUsd(invoice.invAmount)}</div>
                </div>
                <div className="flex flex-wrap items-baseline gap-x-1 text-right sm:block">
                  <div className="text-gray-500">{invoice.depositPool ? tx('可用余额', 'Available') : <>
                    <span className={styles.desktop}>{tx('未收金额', 'Outstanding')}</span>
                    <span className={styles.mobile}>{tx('未收', 'Due')}</span>
                  </>}</div>
                  <div className={`font-semibold ${invoice.invBalance > 0 ? 'text-red-700' : 'text-green-700'}`}>
                    {formatLedgerUsd(invoice.depositPool?.availableTotal ?? invoice.invBalance)}
                  </div>
                </div>
              </div>
            </div>
          </CardHeader>

          {expandedInvoices.has(invoice.id) && (
            <CardContent className={styles.invoiceBody + " border-t px-2 pt-2 sm:px-6"}>
              {invoice.depositPool ? <DepositPoolTable pool={invoice.depositPool} tx={tx} isAdmin={isAdmin}
                onHistory={onOpenOrderHistory} onTransfer={onOpenTransfer} onChanged={() => { void onSourceChanged?.(); }} /> : <>
              <div className={styles.detailsTitle + " mb-2 flex flex-wrap items-center justify-between gap-1"}>
                <h4 className="font-medium">{tx('订单明细', 'Order Details')}</h4>
                <div className="flex min-w-0 flex-wrap gap-1 sm:justify-end">
                  {isAdmin && (
                    branchAdminOptions.length > 0 ? (
                      <>
                        <Select
                          value={invoiceBranchAdminSelections[invoice.id] || undefined}
                          onValueChange={(value) => onInvoiceBranchAdminSelect(invoice.id, value)}
                        >
                          <SelectTrigger className="w-[240px] max-w-full" data-testid={`invoice-assign-admin-select-${invoice.id}`}>
                            <SelectValue placeholder={tx('分配给分支ADMIN', 'Assign to branch admin')} />
                          </SelectTrigger>
                          <SelectContent>
                            {branchAdminOptions.map((option) => (
                              <SelectItem key={option.id} value={option.id}>
                                {option.name ? `${option.name} (${option.email})` : option.email}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => onAssignInvoiceBranchAdmin(invoice.id)}
                          data-testid={`invoice-assign-admin-button-${invoice.id}`}
                          disabled={branchAdminLoading || assigningInvoiceId === invoice.id || !invoiceBranchAdminSelections[invoice.id]}
                        >
                          {assigningInvoiceId === invoice.id && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
                          {tx('分配', 'Assign')}
                        </Button>
                      </>
                    ) : (
                      <div className={styles.desktop + " text-xs text-gray-500"}>
                        {tx('当前无可分配的分支ADMIN', 'No branch admin available')}
                      </div>
                    )
                  )}
                  {isManager && !invoice.source && (
                    <Button size="sm" variant="outline" onClick={() => onStartAddOrder(invoice.id)}>
                      <Plus className="h-4 w-4 mr-1" />
                      {tx('添加订单', 'Add Order')}
                    </Button>
                  )}
                </div>
              </div>

              <div className={styles.detailPanel + " min-w-0"}>
              <Table className={styles.list + " " + styles.invoiceLines}>
                <TableHeader>
                  <TableRow>
                    <TableHead>{tx('客户单号 (ORDER)', 'Order No. (ORDER)')}</TableHead>
                    <TableHead>MARK</TableHead>
                    <TableHead>{tx('金额 (AMOUNT)', 'Amount (AMOUNT)')}</TableHead>
                    <TableHead>{tx('未收金额', 'Outstanding')}</TableHead>
                    <TableHead className="text-right">{tx('操作', 'Actions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {invoice.orders.map((order) => (
                    <TableRow key={order.id}>
                      <TableCell className="font-medium">
                        <button
                          type="button"
                          className={`min-h-10 text-left underline ${order.needsCustomerFix ? 'text-red-600' : 'text-blue-600'}`}
                          onClick={() => onOpenOrderHistory(order.id, order.orderNo)}
                        >
                          {formatOrderNameDisplay(order.orderNo)}
                        </button>
                        {order.needsCustomerFix && (
                          <div className="text-xs text-red-700">{tx('请修复客户信息', 'Please fix customer information')}</div>
                        )}
                      </TableCell>
                      <TableCell>{order.customerMark || '-'}{!!order.relocationMarks?.length&&<span className="ml-1 text-teal-800">→ {order.relocationMarks.join(' / ')}</span>}{order.pendingRelocation&&<span className="block text-xs font-medium text-amber-900 dark:text-amber-300">{tx('转移审批中','Pending approval')}</span>}</TableCell>
                      <TableCell className={styles.money}>{formatLedgerUsd(order.amount)}</TableCell>
                      <TableCell data-label={tx('未收', 'Due')} className={order.orderBalance > 0 ? 'text-red-700' : 'text-green-700'}>
                        {formatLedgerUsd(Math.abs(order.orderBalance))}
                        {!!order.roundingAdjustment && <span className={styles.desktop+" block text-xs"}>{tx('尾差结清','Rounding Adjustment')} · {formatLedgerUsd(order.roundingAdjustment)}</span>}
                        {order.orderBalance < 0 && <span className="ml-1 text-xs">{tx('(多付)', '(Overpaid)')}</span>}
                      </TableCell>
                      <TableCell className={styles.extra + " text-right"}>
                        {orderActions(invoice, order, false)}
                      </TableCell>
                      <td className={styles.more}>
                        <ListMore label={tx('更多操作', 'More actions') + ' ' + order.orderNo}
                          title={formatOrderNameDisplay(order.orderNo)}
                          description={invoice.invNo + ' · ' + (order.customerMark || '-')}>
                          <MoreFields fields={[
                            [tx('金额', 'Amount'), formatLedgerUsd(order.amount)],
                            [order.orderBalance < 0 ? tx('多付', 'Overpaid') : tx('未收金额', 'Outstanding'), formatLedgerUsd(Math.abs(order.orderBalance))],
                          ]} />
                          {!!order.roundingAdjustment && <p className="text-sm">{tx('尾差结清','Rounding Adjustment')} · {formatLedgerUsd(order.roundingAdjustment)}</p>}
                          <div className={sheetButtons}>{orderActions(invoice, order, true)}</div>
                        </ListMore>
                      </td>
                    </TableRow>
                  ))}
                  {invoice.orders.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={5} className="text-center py-4 text-gray-500">
                        {tx('暂无订单', 'No orders')}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
              </div>

              {addingOrderToInvoice === invoice.id && (
                <div className="mt-4 p-4 bg-gray-50 rounded-lg">
                  <h5 className="font-medium mb-3">{tx('添加新订单', 'Add New Order')}</h5>
                  {addError && (
                    <Alert variant="destructive" className="mb-3">
                      <AlertDescription>{addError}</AlertDescription>
                    </Alert>
                  )}
                  <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
                    <Input
                      placeholder={tx('客户单号', 'Order number')}
                      value={newOrderNo}
                      onChange={(e) => onNewOrderNoChange(e.target.value)}
                      className="flex-1"
                    />
                    <MoneyInput
                      placeholder={tx('金额', 'Amount')}
                      value={newOrderAmount}
                      onValueChange={onNewOrderAmountChange}
                      className="w-full sm:w-32"
                    />
                    <Input
                      placeholder={tx('客户MARK(必填)', 'Customer MARK (required)')}
                      value={newOrderCustomerMark}
                      onChange={(e) => onNewOrderCustomerMarkChange(e.target.value)}
                      className="w-full sm:w-44"
                    />
                    {newOrderCustomerCandidates.length > 1 && (
                      <select
                        className="border rounded-md px-2 py-2 text-sm"
                        value={newOrderCustomerId}
                        onChange={(e) => onNewOrderCustomerSelect(e.target.value)}
                      >
                        <option value="">{tx('选择客户', 'Select customer')}</option>
                        {newOrderCustomerCandidates.map((candidate) => (
                          <option key={candidate.id} value={candidate.id}>{candidate.mark}/{formatOrderNameDisplay(candidate.orderName)}</option>
                        ))}
                      </select>
                    )}
                    <Button onClick={onSubmitAddOrder} disabled={submitting}>
                      {submitting && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
                      {tx('添加', 'Add')}
                    </Button>
                    <Button variant="outline" onClick={onCancelAddOrder}>
                      {tx('取消', 'Cancel')}
                    </Button>
                  </div>
                </div>
              )}
              </>}
            </CardContent>
          )}
        </Card>
      ))}
    </div>
  );
}
