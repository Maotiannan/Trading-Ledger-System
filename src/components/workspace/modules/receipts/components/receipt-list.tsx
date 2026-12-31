'use client';

import styles from '../../shared/compact-list.module.css';
import { ListMore } from '../../shared/list-more';
import { ReturnedDeposit } from '../../shared/returned-deposit';
import { SheetClose } from '@/components/ui/sheet';

import { canEditReceiptStatus } from '@/lib/ledger-action-policy';
import type { Receipt } from '@/lib/store';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ledgerStatusLabel } from '@/lib/ledger-status-label';
import { Card, CardContent } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ListPagination } from '@/components/workspace/modules/shared/list-pagination';
import { formatAppDate } from '@/lib/app-time';
import { formatOrderNameDisplay, formatLedgerUsd } from '@/lib/display-format';
import { Check, Eye, PenSquare, Pencil, RotateCcw, Trash2 } from 'lucide-react';

export type ReceiptListProps = {
  receipts: Receipt[];
  paginatedReceipts: Receipt[];
  currentPage: number;
  totalPages: number;
  isAdmin: boolean;
  currentUserId?: string | null;
  canEdit: boolean;
  canResumeSigning: boolean;
  tx: (zh: string, en: string) => string;
  getStatusBadge: (status: string) => React.ReactNode;
  onViewImage: (receipt: Receipt) => void;
  onEditReceipt: (receipt: Receipt) => void;
  onMarkReceived: (receiptId: string) => void;
  onDeleteReceipt: (receiptId: string) => void;
  onReverseTransfer?: (receiptId: string) => void;
  onResumeSigning: (receiptId: string) => void;
  onPreviousPage: () => void;
  onNextPage: () => void;
  pageSize: number;
  pageSizeOptions: readonly number[];
  onPageSizeChange: (nextPageSize: number) => void;
};

function statusDot(status: string) {
  switch (status) {
    case 'RECEIVED':
    case 'SR_Received': return 'bg-emerald-500';
    case 'SIGNING_PENDING':
    case 'Waiting_SWIFT': return 'bg-amber-500';
    case 'Bank_Transfer': return 'bg-sky-500';
    default: return 'bg-muted-foreground';
  }
}

function Action({ title, onClick, className, children, mobile }: {
  title: string;
  onClick: () => void;
  className?: string;
  children: React.ReactNode;
  mobile: boolean;
}) {
  const button = (
    <Button size="sm" variant="ghost" onClick={onClick} title={title} aria-label={title}
      className={mobile ? 'h-12 w-full justify-start gap-3 text-base ' + (className || '') : className}>
      {children}{mobile && title}
    </Button>
  );
  return mobile ? <SheetClose asChild>{button}</SheetClose> : button;
}

export function ReceiptList({
  receipts,
  paginatedReceipts,
  currentPage,
  totalPages,
  isAdmin,
  currentUserId,
  canEdit,
  canResumeSigning,
  tx,
  getStatusBadge,
  onViewImage,
  onEditReceipt,
  onMarkReceived,
  onDeleteReceipt,
  onReverseTransfer,
  onResumeSigning,
  onPreviousPage,
  onNextPage,
  pageSize,
  pageSizeOptions,
  onPageSizeChange,
}: ReceiptListProps) {
  return <>
    <Card className="py-0">
      <CardContent className="p-0">
        <div className="min-w-0">
        <Table className={styles.list + " " + styles.receipts}>
          <TableHeader>
            <TableRow>
              <TableHead>{tx('收据号', 'Receipt No.')}</TableHead>
              <TableHead>{tx('客户单号', 'Order No.')}</TableHead>
              <TableHead>MARK</TableHead>
              <TableHead>{tx('付款金额', 'Amount')}</TableHead>
              <TableHead>{tx('余额', 'Balance')}</TableHead>
              <TableHead>{tx('付款人', 'Payer')}</TableHead>
              <TableHead>{tx('状态', 'Status')}</TableHead>
              <TableHead>{tx('创建时间', 'Created At')}</TableHead>
              <TableHead>{tx('操作', 'Actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {paginatedReceipts.map((receipt) => {
              const canEditThisReceipt = !receipt.isSystemTransfer
                && !receipt.transferSummary
                && canEditReceiptStatus(receipt.status)
                && canEdit
                && (receipt.status !== 'RECEIVED' || isAdmin);
              const isSigningPendingCreator = receipt.status === 'SIGNING_PENDING' && (receipt.managedById || receipt.creator?.id) === currentUserId;
              const canDeleteThisReceipt =
                (!receipt.isSystemTransfer || receipt.signedTransferState === 'PENDING_SIGNATURE')
                && receipt.status !== 'TRANSFERRED'
                && !receipt.transferSummary
                && receipt.status !== 'Bank_Transfer'
                && (receipt.status !== 'RECEIVED' || isAdmin)
                && (receipt.status !== 'SIGNING_PENDING' || isAdmin || isSigningPendingCreator);
              const type=receipt.paymentType && ({
                'Full payment':tx('全款','Full payment'),Final:tx('尾款','Final payment'),Initial:tx('首款','Initial payment'),
                Std:tx('普通付款','Standard payment'),Deposit:tx('定金','Deposit'),
              })[receipt.paymentType];
              const settlement=type && <div className="text-xs text-muted-foreground">{type}
                {!!receipt.roundingAdjustment && <div>{tx('尾差结清','Rounding Adjustment')} · {formatLedgerUsd(receipt.roundingAdjustment)}</div>}
              </div>;
              const status = receipt.signedTransferState === 'VOIDED' ? 'VOIDED' : receipt.status;
              const date = formatAppDate(receipt.createdAt);
              const payer = receipt.transferReference ? 'Transferred from ' + receipt.transferReference : receipt.payer || '-';
              const transferDetails = receipt.transferSummary && (
                    <details className="mt-1 min-w-32 text-xs">
                      <summary className="cursor-pointer text-blue-700 dark:text-blue-300">
                        {Number(receipt.transferSummary.reserved) > 0
                          ? tx('转移待签名', 'Transfer pending')
                          : receipt.status === 'TRANSFERRED' ? tx('转移明细', 'Transfer details') : tx('部分已转移', 'Partially transferred')}
                      </summary>
                      <div className="space-y-1 py-1">
                        <div>{tx('已转', 'Transferred')} {formatLedgerUsd(Number(receipt.transferSummary.transferred))}</div>
                        <div>{tx('已冻结', 'Reserved')} {formatLedgerUsd(Number(receipt.transferSummary.reserved))}</div>
                        <div>{tx('剩余有效金额', 'Effective remainder')} {formatLedgerUsd(Number(receipt.transferSummary.remaining))}</div>
                        {receipt.transferSummary.targets.map(target => <div key={target.receiptNo}>
                          {target.receiptNo} · {formatLedgerUsd(Number(target.amount))}
                        </div>)}
                      </div>
                    </details>
                  );
              const actions = (mobile: boolean) => (
                <div className={mobile ? 'grid gap-1 border-t pt-2' : 'flex items-center gap-1'}>
                    {receipt.imageUrl && (
                      <Action mobile={mobile} onClick={() => onViewImage(receipt)} title={tx('查看图片', 'View image')}>
                        <Eye className="h-4 w-4" />
                      </Action>
                    )}
                    {canEditThisReceipt && (
                      <Action mobile={mobile} onClick={() => onEditReceipt(receipt)} title={tx('修改收据', 'Edit receipt')}>
                        <Pencil className="h-4 w-4" />
                      </Action>
                    )}
                    {receipt.status === 'SIGNING_PENDING' && canResumeSigning && (
                      <Action mobile={mobile}
                        onClick={() => onResumeSigning(receipt.id)}
                        title={tx('继续签名', 'Resume signing')}
                        className="text-blue-600 hover:text-blue-700"
                      >
                        <PenSquare className="h-4 w-4" />
                      </Action>
                    )}
                    {receipt.status !== 'RECEIVED' && receipt.status !== 'SIGNING_PENDING' && receipt.status !== 'TRANSFERRED'
                      && receipt.signedTransferState !== 'VOIDED' && isAdmin && (
                      <Action mobile={mobile}
                        onClick={() => onMarkReceived(receipt.id)}
                        title={tx('确认完成', 'Confirm completion')}
                        className="text-green-600 hover:text-green-700"
                      >
                        <Check className="h-4 w-4" />
                      </Action>
                    )}
                    {canDeleteThisReceipt && (
                      <Action mobile={mobile} onClick={() => onDeleteReceipt(receipt.id)} title={tx('申请删除', 'Request deletion')}>
                        <Trash2 className="h-4 w-4 text-red-500" />
                      </Action>
                    )}
                    {isAdmin && receipt.isSystemTransfer && (!receipt.signedTransferState || receipt.signedTransferState === 'COMPLETED') && onReverseTransfer && (
                      <Action mobile={mobile}
                        onClick={() => onReverseTransfer(receipt.id)}
                        title={tx('撤销转移', 'Reverse transfer')}
                        className="text-amber-600 hover:text-amber-700"
                      >
                        <RotateCcw className="h-4 w-4" />
                      </Action>
                    )}
                </div>
              );
              return (
              <TableRow data-record={receipt.id} key={receipt.id} className={receipt.needsCustomerFix ? 'bg-red-50 dark:bg-red-950/40' : ''}>
                <TableCell className={styles.number}>{receipt.receiptNo || '-'}{receipt.pendingRelocation&&<span className="block text-xs font-medium text-amber-900 dark:text-amber-300">{tx('转移审批中','Pending approval')}</span>}
                  {!!receipt.returnedDeposits?.length && <>
                    <span className={styles.desktop}>{receipt.returnedDeposits.map((event,i)=><ReturnedDeposit key={i} event={event} tx={tx}/>)}</span>
                    <span className={styles.mobile + ' block text-xs text-teal-900 dark:text-teal-200'}>{tx('已退预付款池','Returned to pool')}</span>
                  </>}
                </TableCell>
                <TableCell className={styles.order}>
                  {formatOrderNameDisplay(receipt.orderNo)}
                  {receipt.needsCustomerFix && <div className="text-xs text-red-500">{tx('请修复客户信息', 'Please fix customer information')}</div>}
                </TableCell>
                <TableCell className={styles.desktop}>{receipt.customerMark || '-'}</TableCell>
                <TableCell className={styles.money}>{formatLedgerUsd(receipt.usd)}</TableCell>
                <TableCell className={styles.money} data-label={tx('余额', 'Balance')}>
                  {typeof receipt.balanceAfter === 'number' ? formatLedgerUsd(receipt.balanceAfter) : '-'}
                </TableCell>
                <TableCell className={styles.payer}>{payer}</TableCell>
                <TableCell className={styles.status}>
                  <div className={styles.desktop}>
                    {status === 'VOIDED' || status === 'TRANSFERRED'
                      ? <Badge variant="outline">{ledgerStatusLabel(status, tx)}</Badge>
                      : getStatusBadge(status)}
                    {settlement}
                    {transferDetails}
                  </div>
                  <div className={styles.metadata}>
                    <span className="inline-flex items-center gap-1.5">
                      <span aria-hidden className={'size-2 shrink-0 rounded-full ' + statusDot(status)} />
                      {ledgerStatusLabel(status, tx)}
                    </span>
                    <time>{date}</time>
                    {receipt.transferSummary && status !== 'TRANSFERRED' && (
                      <span>{Number(receipt.transferSummary.reserved) > 0
                        ? tx('转移待签名', 'Transfer pending')
                        : ledgerStatusLabel('PARTIALLY_TRANSFERRED', tx)}</span>
                    )}
                  </div>
                </TableCell>
                <TableCell className={styles.date}>{date}</TableCell>
                <td className={styles.more}>
                  <ListMore
                    label={tx('更多操作', 'More actions') + ' ' + (receipt.receiptNo || receipt.orderNo || receipt.id)}
                    title={tx('收据', 'Receipt') + ' ' + (receipt.receiptNo || '-')}
                    description={formatOrderNameDisplay(receipt.orderNo) + ' · ' + formatLedgerUsd(receipt.usd)}
                  >
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
                      <dt className="text-muted-foreground">MARK</dt><dd>{receipt.customerMark || '-'}</dd>
                      <dt className="text-muted-foreground">{tx('付款人', 'Payer')}</dt><dd>{payer}</dd>
                    </dl>
                    {settlement}
                    {transferDetails}
                    {receipt.returnedDeposits?.map((event,i)=><ReturnedDeposit key={i} event={event} tx={tx}/>)}
                    {actions(true)}
                  </ListMore>
                </td>
                <TableCell className={styles.extra}>{actions(false)}</TableCell>
              </TableRow>
            );
            })}
            {receipts.length === 0 && (
              <TableRow>
                <TableCell colSpan={9} className="text-center py-8 text-gray-500">
                  {tx('暂无收据', 'No receipts')}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        </div>

      </CardContent>
    </Card>

    {receipts.length > 0 && (
      <ListPagination
        idPrefix="receipt"
        tx={tx}
        currentPage={currentPage}
        totalPages={totalPages}
        totalCount={receipts.length}
        pageSize={pageSize}
        pageSizeOptions={pageSizeOptions}
        onPreviousPage={onPreviousPage}
        onNextPage={onNextPage}
        onPageSizeChange={onPageSizeChange}
      />
    )}
  </>;
}
