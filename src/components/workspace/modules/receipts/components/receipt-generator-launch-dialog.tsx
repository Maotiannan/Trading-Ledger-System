'use client';

import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { MoneyInput } from '@/components/workspace/modules/shared/money-input';
import { formatCustomerPayerLabel } from '@/lib/customer-display';
import { formatLedgerUsd } from '@/lib/display-format';
import {
  RECEIPT_GENERATOR_CASH_RECEIVED_BY,
  RECEIPT_GENERATOR_FRAIS_STATUSES,
  RECEIPT_GENERATOR_PAYMENT_MODES,
  RECEIPT_GENERATOR_PAYMENT_TYPES,
  RECEIPT_GENERATOR_RECEIVED_BY_OPTIONS,
  normalizeReceiptGeneratorFraisStatus,
  normalizeReceiptGeneratorPaymentMode,
  normalizeReceiptGeneratorPaymentType,
  normalizeReceiptGeneratorReceivedBy,
  type ReceiptGeneratorFraisStatus,
  type ReceiptGeneratorPaymentMode,
  type ReceiptGeneratorPaymentType,
  type ReceiptGeneratorReceivedBy,
} from '@/lib/receipt-generator-layout';

type OrderContext = {
  buyers?:(import('@/lib/relocation/collection').Buyer & {quote?:import('@/lib/settlement/quote').SigningQuote})[];
  invNo: string | null;
  customer: {
    id: string;
    mark: string;
    companyName?: string | null;
    name: string;
    phone: string | null;
    city: string | null;
  } | null;
  balanceBefore: number | null;
  suggestedPaymentType?: ReceiptGeneratorPaymentType | null;
  preview?: {
    balanceAfter: number | null;
    roundingAdjustment?: number;
  } | null;
};

export type ReceiptGeneratorLaunchDialogProps = {
  buyerId?:string; onBuyer?:(value:string)=>void;
  previousOpening?: {orderNo: string; usdAmount: number} | null;
  onNewOpening?: () => void;
  open: boolean;
  orderNo: string;
  usdAmount: string;
  receiptNo: string;
  paymentMode: ReceiptGeneratorPaymentMode;
  fraisStatus: ReceiptGeneratorFraisStatus;
  paymentType: ReceiptGeneratorPaymentType;
  receivedBy: ReceiptGeneratorReceivedBy;
  loadingContext: boolean;
  creatingSession: boolean;
  error: string | null;
  context: OrderContext | null;
  tx: (zh: string, en: string) => string;
  onOpenChange: (open: boolean) => void;
  onOrderNoChange: (value: string) => void;
  onUsdAmountChange: (value: string) => void;
  onPaymentModeChange: (value: ReceiptGeneratorPaymentMode) => void;
  onFraisStatusChange: (value: ReceiptGeneratorFraisStatus) => void;
  onPaymentTypeChange: (value: ReceiptGeneratorPaymentType) => void;
  onReceivedByChange: (value: ReceiptGeneratorReceivedBy) => void;
  onSubmit: () => void;
};

function money(value: number | null) {
  return formatLedgerUsd(value);
}

export function ReceiptGeneratorLaunchDialog({
  open, previousOpening, onNewOpening,
  orderNo,
  usdAmount,
  receiptNo,
  paymentMode,
  fraisStatus,
  paymentType,
  receivedBy,
  loadingContext,
  creatingSession,
  error,
  context:rawContext,buyerId,onBuyer,
  tx,
  onOpenChange,
  onOrderNoChange,
  onUsdAmountChange,
  onPaymentModeChange,
  onFraisStatusChange,
  onPaymentTypeChange,
  onReceivedByChange,
  onSubmit,
}: ReceiptGeneratorLaunchDialogProps) {
  const buyers=rawContext?.buyers||[];
  const chosen=buyers.length===1?buyers[0]:buyers.find(c=>c.id===buyerId);
  const verifiedType = chosen?.quote?.suggestedPaymentType ??
    (typeof rawContext?.preview?.roundingAdjustment === 'number' ? rawContext.suggestedPaymentType : null);
  const context=rawContext&&buyers.length?{...rawContext,customer:chosen,balanceBefore:chosen?.quote?.balanceBefore ?? (chosen?Number(chosen.balance):null),
    preview:chosen?.quote ?? (chosen?{balanceAfter:Number(chosen.balance)-Number(usdAmount),roundingAdjustment:0}:null)}:rawContext;
  const customerLabel = context?.customer
    ? formatCustomerPayerLabel({
        companyName: context.customer.companyName,
        name: context.customer.name,
        mark: context.customer.mark,
      }, { fallbackToMark: true })
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1rem)] max-w-[calc(100vw-1rem)] overflow-hidden p-0 sm:max-w-2xl">
        <div className="flex max-h-[90dvh] flex-col">
          <DialogHeader className="shrink-0 border-b px-4 py-4 sm:px-6">
            <DialogTitle>{tx('生成签名收据', 'Generate Signed Receipt')}</DialogTitle>
            <DialogDescription>
              {tx('先填写订单和金额，再进入签名窗口。签名前系统会先创建一条待签名收据记录。', 'Fill the order and amount first, then continue to the signing window. A pending receipt record will be created before signing.')}
            </DialogDescription>
          </DialogHeader>

        <div data-testid="receipt-generator-scroll-body" className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6">
          {previousOpening && <div className="space-y-2 rounded border p-3">
            <p>{tx('上一次开单', 'Previous opening')}: {previousOpening.orderNo} · {formatLedgerUsd(previousOpening.usdAmount)}</p>
            <Button disabled={creatingSession} onClick={onSubmit}>{tx('继续上次开单', 'Continue previous opening')}</Button>
            <Button disabled={creatingSession} variant="outline" onClick={onNewOpening}>{tx('另开一笔', 'Start a different payment')}</Button>
          </div>}
          <fieldset disabled={!!previousOpening || creatingSession} className="space-y-4"><div className="grid gap-2">
            <Label htmlFor="receipt-generator-receipt-no">{tx('收据号', 'Receipt No.')}</Label>
            <Input
              id="receipt-generator-receipt-no"
              value={receiptNo}
              inputMode="numeric"
              placeholder={tx('提交时自动分配', 'Assigned automatically on submit')}
              readOnly
              className="bg-muted"
            />
            <p className="text-xs text-muted-foreground">
              {tx('提交时由服务器原子分配，显示值仅作预览。', 'The server assigns this atomically on submit. The displayed value is only a preview.')}
            </p>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="receipt-generator-order-no">ORDER NO</Label>
            <Input
              id="receipt-generator-order-no"
              value={orderNo}
              onChange={(event) => onOrderNoChange(event.target.value)}
              placeholder="Big Alpha-07"
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor="receipt-generator-usd-amount">{tx('收款金额 USD', 'USD Amount')}</Label>
            <MoneyInput
              id="receipt-generator-usd-amount"
              min="0"
              step="0.01"
              value={usdAmount}
              onValueChange={onUsdAmountChange}
              placeholder="2500"
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor="receipt-generator-payment-type">{tx('付款类型', 'Payment Type')}</Label>
            <select
              id="receipt-generator-payment-type"
              className="h-10 rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={paymentType === 'Deposit' ? paymentType : verifiedType ?? paymentType}
              onChange={(event) => onPaymentTypeChange(normalizeReceiptGeneratorPaymentType(event.target.value))}
            >
              {RECEIPT_GENERATOR_PAYMENT_TYPES.map((type) => (
                <option key={type} value={type} disabled={!!verifiedType && type !== verifiedType && type !== 'Deposit'}>{type}</option>
              ))}
            </select>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="receipt-generator-payment-mode">{tx('支付方式', 'Mode de paiement')}</Label>
            <select
              id="receipt-generator-payment-mode"
              className="h-10 rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={paymentMode}
              onChange={(event) => onPaymentModeChange(normalizeReceiptGeneratorPaymentMode(event.target.value))}
            >
              {RECEIPT_GENERATOR_PAYMENT_MODES.map((mode) => (
                <option key={mode} value={mode}>{mode}</option>
              ))}
            </select>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="receipt-generator-frais">Frais</Label>
            <select
              id="receipt-generator-frais"
              className="h-10 rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={fraisStatus}
              onChange={(event) => onFraisStatusChange(normalizeReceiptGeneratorFraisStatus(event.target.value))}
            >
              {RECEIPT_GENERATOR_FRAIS_STATUSES.map((status) => (
                <option key={status} value={status}>{status}</option>
              ))}
            </select>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="receipt-generator-received-by">Reçu par</Label>
            <select
              id="receipt-generator-received-by"
              className="h-10 rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={receivedBy}
              onChange={(event) => onReceivedByChange(normalizeReceiptGeneratorReceivedBy(event.target.value))}
            >
              {RECEIPT_GENERATOR_RECEIVED_BY_OPTIONS.map((receiver) => (
                <option key={receiver} value={receiver}>
                  {receiver === RECEIPT_GENERATOR_CASH_RECEIVED_BY
                    ? tx('现金（Espèces）', 'Cash (Espèces)')
                    : receiver}
                </option>
              ))}
            </select>
          </div>

          {buyers.length===1&&chosen?.pending&&<p>{tx('付款客户','Paying customer')} · {chosen.mark} · {tx('转移审批中','Pending approval')}</p>}
          {buyers.length>1&&<label className="block">{tx('付款客户','Paying customer')}
          <select className="min-h-11 w-full rounded border px-2" value={chosen?.id||''} onChange={e=>onBuyer?.(e.target.value)}>
           <option value="">{tx('请选择','Select buyer')}</option>
           {buyers.map(c=><option key={c.id} value={c.id}>{c.mark} · ${c.balance}{c.pending&&tx(' · 转移审批中',' · Pending approval')}</option>)}
          </select></label>}
          <div className="rounded-lg border p-4 text-sm space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-medium">{tx('订单上下文', 'Order Context')}</span>
              {loadingContext && <span className="text-muted-foreground">{tx('匹配中...', 'Matching...')}</span>}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <div className="text-muted-foreground">{tx('发票号', 'Invoice No.')}</div>
                <div>{context?.invNo || '-'}</div>
              </div>
              <div>
                <div className="text-muted-foreground">{tx('客户', 'Customer')}</div>
                <div>{customerLabel || '-'}</div>
              </div>
              <div>
                <div className="text-muted-foreground">{tx('电话', 'Phone')}</div>
                <div>{context?.customer?.phone || '-'}</div>
              </div>
              <div>
                <div className="text-muted-foreground">{tx('签名前余额', 'Balance Before')}</div>
                <div>{money(context?.balanceBefore ?? null)}</div>
              </div>
              <div>
                <div className="text-muted-foreground">{tx('签名后余额', 'Balance After')}</div>
                <div>{money(context?.preview?.balanceAfter ?? null)}</div>
                {!!context?.preview?.roundingAdjustment && <div className="text-xs text-muted-foreground">{tx('尾差结清','Rounding Adjustment')} · {money(context.preview.roundingAdjustment)}</div>}
              </div>
            </div>
          </div>

          {error && (
            <p className="text-sm text-red-600">{error}</p>
          )}</fieldset>
        </div>

        <DialogFooter data-testid="receipt-generator-footer" className="shrink-0 border-t px-4 py-4 flex-col-reverse gap-2 sm:flex-row sm:gap-0 sm:px-6">
          <Button variant="outline" onClick={() => onOpenChange(false)}>{tx('取消', 'Cancel')}</Button>
          <Button onClick={onSubmit} disabled={!!previousOpening || creatingSession}>
            {creatingSession ? tx('创建中...', 'Creating...') : tx('进入签名', 'Continue to signing')}
          </Button>
        </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
