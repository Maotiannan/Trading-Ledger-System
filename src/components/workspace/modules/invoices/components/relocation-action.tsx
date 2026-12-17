'use client';

import { useEffect, useState } from 'react';
import { ArrowLeftRight, ChevronDown } from 'lucide-react';
import { ApprovalSection } from '../../deletions/approval-section';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { apiCall, getApiErrorMessage } from '@/components/workspace/api/client';
import { invalidateLedgerData } from '../../dashboard/ledger-data-revalidation';
import type { Book } from '@/lib/relocation/book';

import { toast } from '@/hooks/use-toast';
import { formatAppDate } from '@/lib/app-time';

type Text = (zh: string, en: string) => string;
type Preview = {
  previousDue: string;
  previousPaid: string;
  kind: string;
  orderNo: string;
  invoiceNo: string;
  originalMark: string;
  targetMark: string;
  amount: string;
  due: string;
  paid: string;
  returned: string;
  before: string;
  after: string;
  targetBefore: string;
  targetAfter: string;
  receipts: string[];
};
type Decision = { requestId: string; revision: string; preview: Preview };
type Target = { id: string; mark: string; name: string };
type Operation = 'ALL' | 'UNPAID' | 'PART' | 'PAID' | 'MATCH' | 'REVOKE';
const money = (n: string) => Number(n).toFixed(2);
const post = async (body: object) =>
  (await apiCall('order-relocation', { method: 'POST', body: JSON.stringify(body) })).data;
function descriptions(tx: Text): Record<Operation, string> {
  return {
    ALL: tx('转移未付及已付', 'Transfer Paid & Outstanding'),
    UNPAID: tx('一键转移未付', 'Transfer Outstanding Only'),
    PART: tx('新增转移', 'Transfer outstanding'),
    PAID: tx('更改归属', 'Reassign payments'),
    REVOKE: tx('撤销转移', 'Revoke relocation'),
    MATCH: tx('人工匹配', 'Match payment'),
  };
}
function Summary({ p, tx }: { p: Preview; tx: Text }) {
  return (
    <div className="space-y-1 rounded-lg bg-muted p-3 text-sm tabular-nums">
      <strong>
        {descriptions(tx)[p.kind as Operation]} · {p.invoiceNo} / {p.orderNo} · ${money(p.amount)}
      </strong>
      <div>
        {tx('已付', 'Paid')} ${p.paid} · {tx('未付', 'Due')} ${p.due}
      </div>
      <div>
        {p.originalMark} {tx('未付', 'Due')} ${p.before} → ${p.after}
      </div>
      {p.targetMark !== p.originalMark && (
        <div>
          {p.targetMark} {tx('未付', 'Due')} ${p.targetBefore} → ${p.targetAfter}
        </div>
      )}
      {!!p.receipts.length && (
        <div>
          {tx('收据', 'Receipts')}: {p.receipts.join(', ')}
        </div>
      )}
      {p.returned !== '0.00' && (
        <p className="text-amber-900 dark:text-amber-300">
          {tx('退回未匹配池或原预付款', 'Returned to unmatched funds or original credit')}: ${p.returned}
        </p>
      )}
    </div>
  );
}

export function RelocationAction({
  mobile = false,
  orderId,
  tx,
  onChanged,
}: {
  mobile?: boolean;
  orderId: string;
  tx: Text;
  onChanged?: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const label = tx('订单转移', 'Order Relocation');
  return (
    <>
      <Button
        size="sm"
        variant={mobile ? "outline" : "ghost"}
        className={mobile ? "text-teal-700 dark:text-teal-300" : "size-10 p-0 text-teal-800"}
        title={label}
        aria-label={label}
        onClick={() => setOpen(true)}
      >
        <ArrowLeftRight className="size-[18px]" />{mobile && tx('转移', 'Relocate')}
      </Button>
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl [overflow-wrap:anywhere]">
            <DialogHeader>
              <DialogTitle>{label}</DialogTitle>
              <DialogDescription>
                {tx('只调整本单归属，保留原单号和付款凭证。', 'Keep the original order and payment documents.')}
              </DialogDescription>
            </DialogHeader>
            <Editor
              orderId={orderId}
              tx={tx}
              finish={() => {
                setOpen(false);
                invalidateLedgerData();
                void onChanged?.();
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
function Editor({ orderId, tx, finish }: { orderId: string; tx: Text; finish: () => void }) {
  const [book, setBook] = useState<Book['view']>();
  const [ids, setIds] = useState<string[]>([]);
  const [amount, setAmount] = useState('');
  const [query, setQuery] = useState('');
  const [targets, setTargets] = useState<Target[]>([]);
  const [customerId, select] = useState('');
  const [note, setNote] = useState('');
  const [action, setAction] = useState<{ kind: Operation; partId?: string; moveId?: string }>();
  const [decision, review] = useState<Decision>();
  const [error, setError] = useState('');
  const [busy, wait] = useState(false);
  const direct = book?.direct;
  const labels = descriptions(tx);
  useEffect(() => {
    let live = true;
    void apiCall('order-relocation?orderId=' + encodeURIComponent(orderId), { cache: 'no-store' })
      .then((r) => {
        if (live) setBook(r.data);
      })
      .catch((e) => {
        if (live) setError(getApiErrorMessage(e, '订单转移失败 / Relocation failed'));
      });
    return () => {
      live = false;
    };
  }, [orderId]);
  useEffect(() => {
    if (!action || action.kind === 'REVOKE' || action.kind === 'MATCH') return;
    let live = true;
    const t = setTimeout(
      () =>
        void apiCall('order-relocation?action=targets&q=' + encodeURIComponent(query), { cache: 'no-store' })
          .then((r) => {
            if (live) setTargets(r.data.filter((c: Target) => c.id !== book?.shares[0].customerId));
          })
          .catch((e) => {
            if (live) setError(getApiErrorMessage(e, '订单转移失败 / Relocation failed'));
          }),
      200,
    );
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query, action, book]);
  const start = (kind: Operation, extra: object = {}) => {
    setError('');
    select('');
    setTargets([]);
    setQuery('');
    review(undefined);
    setAction({ kind, ...extra });
  };
  async function submit() {
    if (!action || busy) return;
    wait(true);
    setError('');
    const proposal = { ...action, customerId, receiptIds: ids, amount };
    try {
      const result = await post({
        orderId,
        proposal,
        note,
        action: decision ? 'submit' : 'preview',
        revision: decision?.revision,
        requestId: decision?.requestId,
      });
      if (!decision) review({ ...result, requestId: crypto.randomUUID() });
      else {
        toast({
          title: result.status === 'APPLIED' ? tx('已生效', 'Applied') : tx('已提交审批', 'Submitted for approval'),
        });
        finish();
      }
    } catch (e) {
      setError(getApiErrorMessage(e, '订单转移失败 / Relocation failed'));
    } finally {
      wait(false);
    }
  }
  if (!book) return <p role="status">{error || tx('加载中…', 'Loading…')}</p>;
  return (
    <div className="space-y-4 text-sm tabular-nums">
      <div className="rounded-lg bg-slate-900 p-3 text-white">
        <strong>
          {book.invoiceNo} / {book.orderNo} · {book.originalMark}
        </strong>
        <div className="mt-2 grid grid-cols-3 gap-2">
          {[tx('总金额', 'Total'), tx('已付', 'Paid'), tx('未付', 'Due')].map((label, i) => (
            <div key={label}>
              {label}
              <div className="font-semibold">${[money(book.amount), book.paid, book.due][i]}</div>
            </div>
          ))}
        </div>
      </div>
      {book.blocked && (
        <p role="alert">
          {tx(
            '存在待签、审批、冻结或转款，请先处理。',
            'Resolve pending signatures, reviews, holds or transfers first.',
          )}
        </p>
      )}
      {action ? (
        <div className="space-y-3">
          <h3 className="font-semibold">{labels[action.kind]}</h3>
          {decision ? (
            <Summary p={decision.preview} tx={tx} />
          ) : (
            <>
              {action.kind === 'PART' && (
                <div className="flex gap-2">
                  <Input
                    aria-label={tx('未付转移金额', 'Outstanding to transfer')}
                    inputMode="decimal"
                    placeholder={tx('输入未付金额', 'Enter outstanding amount')}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                  <Button variant="outline" onClick={() => setAmount(book.shares[0].due)}>
                    {tx('全部', 'All')}
                  </Button>
                </div>
              )}
              {action.kind !== 'REVOKE' && (
                <>
                  {action.kind !== 'MATCH' && (
                    <Input
                      placeholder={tx('搜索客户 MARK 或名称', 'Search MARK or customer name')}
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        select('');
                        setTargets([]);
                      }}
                    />
                  )}
                  <select
                    className="min-h-11 w-full rounded-md border px-2"
                    aria-label={tx('目标客户', 'New buyer')}
                    value={customerId}
                    onChange={(e) => select(e.target.value)}
                  >
                    <option value="">{tx('请选择客户', 'Select customer')}</option>
                    {action.kind === 'MATCH'
                      ? book.shares
                          .filter(
                            (s) =>
                              Number(s.due) > 0 &&
                              (book.unassigned.find((p) => p.id === action.partId)?.kind !== 'EXCESS' ||
                                book.unassigned.find((p) => p.id === action.partId)?.mark === s.mark),
                          )
                          .map((s) => (
                            <option key={s.customerId} value={s.customerId}>
                              {s.mark} · ${s.due}
                            </option>
                          ))
                      : targets.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.mark} · {c.name}
                          </option>
                        ))}
                  </select>
                </>
              )}
              <Input
                placeholder={tx('原因或备注', 'Reason or note')}
                maxLength={500}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </>
          )}
          {error && (
            <p role="alert" className="text-red-700">
              {error}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setAction(undefined);
                review(undefined);
              }}
            >
              {tx('返回', 'Back')}
            </Button>
            <Button disabled={busy || (action.kind !== 'REVOKE' && !customerId)} onClick={() => void submit()}>
              {!decision
                ? tx('预览', 'Preview')
                : direct
                  ? tx('确认生效', 'Confirm and apply')
                  : tx('确认并提交审批', 'Submit for approval')}
            </Button>
          </div>
        </div>
      ) : (
        <fieldset disabled={book.blocked} className="min-w-0 space-y-4">
          <div className="flex flex-wrap gap-2">
            {(['ALL', 'UNPAID'] as const).map((k) => (
              <Button key={k} variant={k === 'ALL' ? 'outline' : 'default'} onClick={() => start(k)}>
                {labels[k]}
              </Button>
            ))}
          </div>
          <div>
            <b>{tx('客户分摊 · 总额 / 已付 / 未付', 'Shares · Total / Paid / Due')}</b>
            {book.shares.map((s) => (
              <div className="flex flex-wrap justify-between border-b py-2" key={s.customerId}>
                <strong>{s.mark}</strong>
                <span>
                  ${money(s.amount)} / ${s.paid} / ${s.due}
                </span>
              </div>
            ))}
          </div>
          <div>
            <b>{tx('收据 · 原票 / 本单抵扣 · 归属', 'Receipts · Face / Applied · Buyer')}</b>
            {book.receipts.map((r) => (
              <label className="flex min-h-11 flex-wrap items-center gap-2 border-b" key={r.id}>
                <input
                  type="checkbox"
                  disabled={!r.eligible}
                  checked={ids.includes(r.id)}
                  onChange={(e) => setIds(e.target.checked ? [...ids, r.id] : ids.filter((id) => id !== r.id))}
                />
                {r.no || '—'} · ${money(r.amount)} / ${r.used}{' '}
                <strong className="ml-auto">{r.marks.join(' / ')}</strong>
              </label>
            ))}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button disabled={!ids.length} variant="outline" onClick={() => start('PAID')}>
                {labels.PAID} ({ids.length})
              </Button>
              <Button onClick={() => start('PART')}>{labels.PART}</Button>
            </div>
          </div>
          {book.unassigned.map((p) => (
            <div key={p.id}>
              {p.kind === 'EXCESS' ? tx('多付', 'Surplus') : tx('转移撤销退回', 'Returned from Relocation')} · {p.no} ·{' '}
              {p.mark} · ${money(p.amount)}{' '}
              <Button variant="outline" onClick={() => start('MATCH', { partId: p.id })}>
                {labels.MATCH}
              </Button>
            </div>
          ))}
          <div>
            <b>{tx('转移记录', 'Relocation history')}</b>
            {book.history.map((m) => (
              <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 border-b py-2">
                {formatAppDate(m.createdAt)} · {m.requester}{' '}
                {m.reviewer && m.reviewer !== m.requester ? ' / ' + m.reviewer : ''} · {m.mark} · ${money(m.amount)}
                {m.note && <span>{m.note}</span>}
                {m.revokedAt ? (
                  tx('已撤销', 'Revoked')
                ) : (
                  <Button variant="outline" onClick={() => start('REVOKE', { moveId: m.id })}>
                    {labels.REVOKE}
                  </Button>
                )}
              </div>
            ))}
          </div>
        </fieldset>
      )}
    </div>
  );
}
export function RelocationInbox({ tx }: { tx: Text }) {
  const [rows, setRows] = useState<
    (Decision & {
      note: string;
      createdAt: string;
      requester: string;
      canReview: boolean;
      currentDue?: string;
      changed: boolean;
    })[] | null
  >(null);
  const [error, setError] = useState('');
  const [busy, wait] = useState(false);
  useEffect(() => {
    let live = true;
    void apiCall('order-relocation?action=inbox', { cache: 'no-store' })
      .then((r) => {
        if (!Array.isArray(r.data)) throw r;
        if (live) setRows(r.data);
      })
      .catch((e) => {
        if (live) setError(getApiErrorMessage(e, '订单转移失败 / Relocation failed'));
      });
    return () => {
      live = false;
    };
  }, []);
  async function decide(requestId: string, action: 'approve' | 'reject') {
    wait(true);
    setError('');
    try {
      const result = await post({ action, requestId });
      if (result?.status !== (action === 'approve' ? 'APPLIED' : 'REJECTED')) throw result;
      invalidateLedgerData();
      setRows(current => current?.filter(r => r.requestId !== requestId) ?? null);
    } catch (e) {
      setError(getApiErrorMessage(e, '订单转移失败 / Relocation failed'));
    } finally {
      wait(false);
    }
  }
  return (
    <ApprovalSection title={tx('订单转移审批', 'Order relocations')} icon={ArrowLeftRight}
      pending={rows?.length ?? null} alert={error}>
      {!error && !rows?.length && (
        <p className="p-5 text-sm text-muted-foreground">
          {rows ? tx('暂无待审批的订单转移', 'No pending order relocations') : tx('加载中…', 'Loading…')}
        </p>
      )}
      {rows?.map((r, index) => (
        <details key={r.requestId} open={index === 0} className="group border-b px-4 last:border-b-0 sm:px-6 [overflow-wrap:anywhere]">
          <summary className="flex cursor-pointer list-none items-center gap-3 py-4 focus-visible:outline-ring">
            <span className="min-w-0 flex-1">
              <strong>{r.preview.orderNo}</strong>
              <span className="mt-1 block text-sm text-muted-foreground">
                {descriptions(tx)[r.preview.kind as Operation]} · {r.preview.originalMark} → {r.preview.targetMark}
              </span>
            </span>
            <span className="font-semibold tabular-nums">${money(r.preview.amount)}</span>
            <ChevronDown aria-hidden className="size-4 shrink-0 group-open:rotate-180" />
          </summary>
          <div className="space-y-3 pb-5">
            <p className="text-sm text-muted-foreground">
              {tx('申请人', 'Requester')} {r.requester} · {formatAppDate(r.createdAt)}{r.note && ' · ' + r.note}
            </p>
            <Summary tx={tx} p={r.preview} />
            {r.changed && (
              <p role="alert" className="text-sm font-medium text-destructive">
                {tx('账务已变化，请拒绝后重新申请。当前整单未付', 'Payments changed. Reject and resubmit. Current total due')}
                : ${r.preview.previousDue} → ${r.currentDue ?? '—'}
              </p>
            )}
            {r.canReview && (
              <div className="grid grid-cols-2 gap-3 sm:ml-auto sm:max-w-xs">
                <Button className="min-h-11" disabled={busy} variant="outline" onClick={() => void decide(r.requestId, 'reject')}>
                  {tx('拒绝', 'Reject')}
                </Button>
                <Button className="min-h-11" disabled={busy || r.changed} onClick={() => void decide(r.requestId, 'approve')}>
                  {tx('批准', 'Approve')}
                </Button>
              </div>
            )}
          </div>
        </details>
      ))}
    </ApprovalSection>
  );
}
