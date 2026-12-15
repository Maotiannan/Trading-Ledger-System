'use client';

import styles from '../../shared/compact-list.module.css';
import { ListMore } from '../../shared/list-more';

import { canEditReceiptStatus } from '@/lib/ledger-action-policy';
import type { Receipt } from '@/lib/store';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ledgerStatusLabel } from '@/lib/ledger-status-label';
import { Card, CardContent } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ListPagination } from '@/components/workspace/modules/shared/list-pagination';
import { formatAppDate } from '@/lib/app-time';
import { formatOrderNameDisplay, formatUsdAmount } from '@/lib/display-format';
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
              return (
              <TableRow data-record={receipt.id} key={receipt.id} className={receipt.needsCustomerFix ? 'bg-red-50' : ''}>
                <TableCell className={styles.number}>{receipt.receiptNo || '-'}</TableCell>
                <TableCell className={styles.order}>
                  {formatOrderNameDisplay(receipt.orderNo)}
                  {receipt.needsCustomerFix && <div className="text-xs text-red-500">{tx('请修复客户信息', 'Please fix customer information')}</div>}
                </TableCell>
                <TableCell className="@max-[1120px]/workspace:hidden">{receipt.customerMark || '-'}</TableCell>
                <TableCell className={styles.money}>{formatUsdAmount(receipt.usd)}</TableCell>
                <TableCell className={styles.money} data-label={tx('余额', 'Balance')}>
                  {typeof receipt.balanceAfter === 'number' ? formatUsdAmount(receipt.balanceAfter) : '-'}
                </TableCell>
                <TableCell className={styles.payer}><span className={styles.mobile}>{receipt.customerMark || '-'} · {tx('付款人', 'Payer')} </span>{receipt.transferReference ? `Transferred from ${receipt.transferReference}` : receipt.payer || '-'}</TableCell>
                <TableCell className={styles.status}>
                  {receipt.signedTransferState === 'VOIDED' ? <Badge variant="outline">{ledgerStatusLabel('VOIDED', tx)}</Badge>
                    : receipt.status === 'TRANSFERRED' ? <Badge variant="outline">{ledgerStatusLabel('TRANSFERRED', tx)}</Badge>
                      : getStatusBadge(receipt.status)}
                  {receipt.transferSummary && (
                    <details className="mt-1 min-w-32 text-xs">
                      <summary className="cursor-pointer text-blue-700">
                        {Number(receipt.transferSummary.reserved) > 0
                          ? tx('转移待签名', 'Transfer pending')
                          : receipt.status === 'TRANSFERRED' ? tx('转移明细', 'Transfer details') : tx('部分已转移', 'Partially transferred')}
                      </summary>
                      <div className="space-y-1 py-1">
                        <div>{tx('已转', 'Transferred')} {formatUsdAmount(Number(receipt.transferSummary.transferred))}</div>
                        <div>{tx('已冻结', 'Reserved')} {formatUsdAmount(Number(receipt.transferSummary.reserved))}</div>
                        <div>{tx('剩余有效金额', 'Effective remainder')} {formatUsdAmount(Number(receipt.transferSummary.remaining))}</div>
                        {receipt.transferSummary.targets.map(target => <div key={target.receiptNo}>
                          {target.receiptNo} · {formatUsdAmount(Number(target.amount))}
                        </div>)}
                      </div>
                    </details>
                  )}
                </TableCell>
                <TableCell className={styles.date}>{formatAppDate(receipt.createdAt)}</TableCell>
                <ListMore id={receipt.receiptNo || receipt.orderNo || receipt.id} label={tx('操作', 'More')} />
                <TableCell className={styles.extra}>
                  <div className="flex flex-wrap items-center gap-1 @min-[1120px]/workspace:flex-nowrap">
                    {receipt.imageUrl && (
                      <Button size="sm" variant="ghost" onClick={() => onViewImage(receipt)} title={tx('查看图片', 'View image')}>
                        <Eye className="h-4 w-4" /><span className={styles.mobile}>{tx('查看图片', 'View image')}</span>
                      </Button>
                    )}
                    {canEditThisReceipt && (
                      <Button size="sm" variant="ghost" onClick={() => onEditReceipt(receipt)} title={tx('修改收据', 'Edit receipt')}>
                        <Pencil className="h-4 w-4" /><span className={styles.mobile}>{tx('修改收据', 'Edit receipt')}</span>
                      </Button>
                    )}
                    {receipt.status === 'SIGNING_PENDING' && canResumeSigning && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onResumeSigning(receipt.id)}
                        title={tx('继续签名', 'Resume signing')}
                        className="text-blue-600 hover:text-blue-700"
                      >
                        <PenSquare className="h-4 w-4" /><span className={styles.mobile}>{tx('继续签名', 'Resume signing')}</span>
                      </Button>
                    )}
                    {receipt.status !== 'RECEIVED' && receipt.status !== 'SIGNING_PENDING' && receipt.status !== 'TRANSFERRED'
                      && receipt.signedTransferState !== 'VOIDED' && isAdmin && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onMarkReceived(receipt.id)}
                        title={tx('确认完成', 'Confirm completion')}
                        className="text-green-600 hover:text-green-700"
                      >
                        <Check className="h-4 w-4" /><span className={styles.mobile}>{tx('确认完成', 'Confirm completion')}</span>
                      </Button>
                    )}
                    {canDeleteThisReceipt && (
                      <Button size="sm" variant="ghost" onClick={() => onDeleteReceipt(receipt.id)} title={tx('申请删除', 'Request deletion')}>
                        <Trash2 className="h-4 w-4 text-red-500" /><span className={styles.mobile}>{tx('申请删除', 'Request deletion')}</span>
                      </Button>
                    )}
                    {isAdmin && receipt.isSystemTransfer && (!receipt.signedTransferState || receipt.signedTransferState === 'COMPLETED') && onReverseTransfer && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onReverseTransfer(receipt.id)}
                        title={tx('撤销转移', 'Reverse transfer')}
                        className="text-amber-600 hover:text-amber-700"
                      >
                        <RotateCcw className="h-4 w-4" /><span className={styles.mobile}>{tx('撤销转移', 'Reverse transfer')}</span>
                      </Button>
                    )}
                  </div>
                </TableCell>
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
