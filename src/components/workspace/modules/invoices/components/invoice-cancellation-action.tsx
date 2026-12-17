'use client';

import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { Invoice } from '@/lib/store';
import { invalidateLedgerData } from '../../dashboard/ledger-data-revalidation';
import { toast } from '@/hooks/use-toast';

type Decision = { requestId: string; invoiceRevision: string; expectedRevision: string; amount: string; number: string; deposit: string; unmatched: string };

export function InvoiceCancellationAction({ mobile = false, invoice, tx, onChanged, disabled }: {
  mobile?: boolean; invoice: Invoice; tx: (zh: string, en: string) => string; onChanged?: () => void | Promise<void>; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [decision, setDecision] = useState<Decision | null>(null);
  const title = tx('核验并撤销 MuCont 账单', 'Verify and cancel MuCont invoice');
  const submit = async (confirm: Decision | null) => {
    if (busy || !invoice.source?.revision) return;
    setOpen(true);
    setMessage('');
    setBusy(true);
    const requestId = confirm?.requestId ?? crypto.randomUUID();
    const invoiceRevision = confirm?.invoiceRevision ?? invoice.source.revision;
    try {
      const response = await fetch('/api/invoice/' + encodeURIComponent(invoice.id) + '/cancellation', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, invoiceRevision, supportsReturns: true, expectedRevision: confirm?.expectedRevision }),
      });
      if (response.status === 403) {
        setDecision(null);
        setMessage(tx('需要整张账单、全部订单和客户的管理权限。', 'You must manage the entire invoice, its orders and customers.'));
        return;
      }
      if (!response.ok) throw Error();
      const { data } = await response.json();
      if (data.status === 'BLOCKED') {
        setDecision(null);
        const code = data.reasonCodes[0];
        setMessage(code === 'SOURCE_PRESENT' ? tx('原发票仍在，请在 MuCont 处理整票删除。', 'The original invoice still exists. Delete it in MuCont.')
          : code === 'FUNDS_LINKED' ? tx('存在待签、冻结、在审、旧转款或归属不明的资金，请先核对。', 'Check pending signatures, reservations, approvals, legacy transfers and payment ownership.')
          : code === 'PLAN_PENDING' || code === 'TASK_PENDING' ? tx('有冻结计划或待处理通知，请先处理。', 'Resolve pending reservations or notifications first.')
          : code === 'SOURCE_UNKNOWN' ? tx('没有明确的原票删除凭证，不能撤销。', 'No verified source deletion record. Cancellation blocked.')
          : tx('账单或来源版本不一致，请刷新核对。', 'Invoice or publication mismatch. Refresh and review.'));
      } else if (!confirm && data.status === 'READY' && data.requestId === requestId && data.ledgerRevision &&
          data.ledgerInvoiceNo === invoice.invNo && typeof data.receivableAmount === 'string') {
        const amounts: unknown[] = [data.depositReturnAmount, data.unassociatedReturnAmount];
        if (!amounts.every(value => value === undefined) &&
            !amounts.every(value => typeof value === 'string' && /^(0|[1-9]\d{0,15})\.\d{2}$/.test(value))) throw Error();
        setDecision({ requestId, invoiceRevision, expectedRevision: data.ledgerRevision,
          amount: data.receivableAmount, number: data.ledgerInvoiceNo,
          deposit: data.depositReturnAmount ?? '0.00', unmatched: data.unassociatedReturnAmount ?? '0.00' });
      } else if (confirm && data.status === 'CANCELLED' && data.receiptId && data.requestId === requestId &&
          data.ledgerRevision === confirm.expectedRevision) {
        setOpen(false);
        setDecision(null);
        invalidateLedgerData();
        toast({ title: tx('已撤销整张账单，审计记录已保留', 'Invoice cancelled. Audit history retained.') });
        try { await onChanged?.(); } catch { toast({ title: tx('请刷新账单列表', 'Refresh the invoice list') }); }
      } else throw Error();
    } catch {
      setMessage(confirm ? tx('撤销结果待确认，请重试同一请求或刷新列表。', 'Outcome unknown. Retry this request or refresh.')
        : tx('暂时无法核实原票删除凭证，未执行撤销。', 'Cannot verify source deletion. No cancellation submitted.'));
    } finally { setBusy(false); }
  };
  return <>
    <Button type="button" variant="ghost" size="sm" disabled={disabled || busy} title={title}
      aria-label={title + ' ' + invoice.invNo} className={mobile ? "text-destructive" : "absolute right-1 top-0 size-10 text-red-700"}
      onClick={() => void submit(null)}><Trash2 className="size-4" />{mobile && title}</Button>
    <Dialog open={open} onOpenChange={next => { if (!busy && !next) { setOpen(false); setDecision(null); } }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="break-words">
            {decision ? tx('MuCont 已确认删除原票。撤销后整张账单将不再计入应收，原始记录保留。', 'MuCont confirmed deletion. The entire invoice will leave receivables. History is preserved.')
              : invoice.invNo}
          </DialogDescription>
        </DialogHeader>
        {decision && <p className="[overflow-wrap:anywhere]">INV NO: {decision.number}<br />
          {tx('账单总额（抵扣前）', 'Invoice total before credits')}: USD {decision.amount}<br />
          {tx('退回定金/预付款池', 'Return to deposits/prepayments')}: USD {decision.deposit}<br />
          {tx('退回待匹配池', 'Return to unmatched receipts')}: USD {decision.unmatched}<br />
          {tx('原收据与文件保留，不新增收入。', 'Receipts and files are retained. No new income.')}</p>}
        <p role="status">{busy ? tx('正在核验…', 'Checking…') : message}</p>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => { setOpen(false); setDecision(null); }}>{tx('关闭', 'Close')}</Button>
          {decision && <Button variant="destructive" disabled={busy} onClick={() => void submit(decision)}>
            {message ? tx('重试原请求', 'Retry original request') : tx('确认撤销整张账单', 'Confirm invoice cancellation')}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
