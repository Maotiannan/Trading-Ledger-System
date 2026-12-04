'use client';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { MoneyInput } from '@/components/workspace/modules/shared/money-input';
import { formatUsdAmount } from '@/lib/display-format';
import { Loader2 } from 'lucide-react';
import { RECEIPT_GENERATOR_RECEIVED_BY } from '@/lib/receipt-generator-layout';
import type { TransferFromOrder, TransferSourceReceipt } from '../types';

export type TransferBalanceDialogProps = {
  open: boolean;
  submitting: boolean;
  error: string;
  transferFromOrder: TransferFromOrder | null;
  transferToOrderNo: string;
  transferAmount: string;
  transferSourceId?: string;
  transferSources?: TransferSourceReceipt[];
  transferSourcesLoading?: boolean;
  transferAvailable?: string;
  transferReceiver?: string;
  operatorName?: string | null;
  onTransferSourceChange?: (value: string) => void;
  onTransferReceiverChange?: (value: string) => void;
  tx: (zh: string, en: string) => string;
  onOpenChange: (open: boolean) => void;
  onTransferToOrderNoChange: (value: string) => void;
  onTransferAmountChange: (value: string) => void;
  onSubmit: () => void;
};

export function TransferBalanceDialog({
  open,
  submitting,
  error,
  transferFromOrder,
  transferToOrderNo,
  transferAmount,
  transferSourceId = '',
  transferSources = [],
  transferSourcesLoading,
  transferAvailable = '0.00',
  transferReceiver = RECEIPT_GENERATOR_RECEIVED_BY,
  operatorName,
  onTransferSourceChange,
  onTransferReceiverChange,
  tx,
  onOpenChange,
  onTransferToOrderNoChange,
  onTransferAmountChange,
  onSubmit,
}: TransferBalanceDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1rem)] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{tx('转移多付余额', 'Transfer Overpayment')}</DialogTitle>
          <DialogDescription>
            {tx('将订单', 'Transfer overpayment from order')} <strong>{transferFromOrder?.orderNo}</strong> {tx('的多付金额转移到其他订单', 'to another order')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-4">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <div className="space-y-2">
            <Label>{tx('当前可转金额', 'Available to transfer')}</Label>
            <div className="text-green-600 font-bold text-lg">{transferSourcesLoading ? '…' : formatUsdAmount(Number(transferAvailable))}</div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="transfer-source-receipt">{tx('原收据', 'Source receipt')}</Label>
            <select id="transfer-source-receipt" value={transferSourceId} disabled={submitting || transferSourcesLoading}
              className="w-full rounded border bg-background px-2 py-2 text-sm"
              onChange={event => onTransferSourceChange?.(event.target.value)}>
              <option value="">{tx('请选择原收据', 'Select the original receipt')}</option>
              {transferSourceId && !transferSources.some(row => row.id === transferSourceId) &&
                <option value={transferSourceId}>{tx('重试上次请求', 'Retry the previous request')}</option>}
              {transferSources.map(row => <option key={row.id} value={row.id}>
                {row.receiptNo || transferFromOrder?.orderNo} · {formatUsdAmount(Number(row.available))}
              </option>)}
            </select>
          </div>
          <div className="space-y-2">
            <Label>{tx('目标订单号', 'Target order number')}</Label>
            <Input
              placeholder={tx('输入目标订单号', 'Enter target order number')}
              value={transferToOrderNo}
              onChange={(e) => onTransferToOrderNoChange(e.target.value)}
            />
            <p className="text-xs text-gray-500">{tx('未建目标单须唯一匹配客户，才会建入定金池。签完前只冻结金额。', 'A new target order must match one customer to enter the deposit pool. Funds remain reserved until both signatures are complete.')}</p>
          </div>
          <div className="space-y-2">
            <Label>{tx('转移金额', 'Transfer amount')}</Label>
            <MoneyInput value={transferAmount} onValueChange={onTransferAmountChange} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="transfer-receiver">{tx('签收人', 'Received by')}</Label>
            <select id="transfer-receiver" className="w-full rounded border bg-background px-2 py-2 text-sm"
              value={transferReceiver} onChange={event => onTransferReceiverChange?.(event.target.value)}>
              <option>{RECEIPT_GENERATOR_RECEIVED_BY}</option>
              {operatorName && operatorName !== RECEIPT_GENERATOR_RECEIVED_BY && <option>{operatorName}</option>}
            </select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>{tx('取消', 'Cancel')}</Button>
          <Button onClick={onSubmit} disabled={submitting || transferSourcesLoading || !transferSourceId}>
            {submitting && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
            {tx('进入签名', 'Continue to signing')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
