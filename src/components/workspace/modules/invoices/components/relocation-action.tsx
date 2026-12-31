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
import type { ReviewView } from '@/lib/relocation/review';
import { formatAppDate, formatAppDateTime } from '@/lib/app-time';

type Text = (zh: string, en: string) => string;
type Preview = {
  orderAmount?: string;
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
        variant={mobile ? 'outline' : 'ghost'}
        className={mobile ? 'text-teal-700 dark:text-teal-300' : 'size-10 p-0 text-teal-800'}
        title={label}
        aria-label={label}
        onClick={() => setOpen(true)}
      >
        <ArrowLeftRight className="size-[18px]" />
        {mobile && tx('转移', 'Relocate')}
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
          title:
            result.status === 'APPLIED' ? tx('已生效', 'Applied') : tx('已提交审批', 'Submitted for approval'),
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
          {!direct && decision && ['PART', 'UNPAID', 'ALL'].includes(action.kind) && (
            <p className="text-sm">
              {tx(
                '提交后立即分摊并允许收款；批准前暂不自动催款或抵扣预付款。',
                'Collection starts on submission. Reminders and credit use wait for approval.',
              )}
            </p>
          )}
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
                              (book.unassigned.find((p) => p.id === action.partId)?.kind === 'UNMATCHED' ||
                                book.unassigned.find((p) => p.id === action.partId)?.customerId === s.customerId),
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
                <strong>
                  {s.mark}
                  {s.pending && tx(' · 转移审批中', ' · Pending approval')}
                </strong>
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
              {p.kind === 'PENDING_RETURN'
                ? tx('审批拒绝退回', 'Returned on rejection')
                : p.kind === 'EXCESS'
                  ? tx('多付', 'Surplus')
                  : tx('转移撤销退回', 'Returned from Relocation')}{' '}
              · {p.no} · {p.mark} · ${money(p.amount)}{' '}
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
                {m.reviewer && m.reviewer !== m.requester ? ' / ' + m.reviewer : ''} · {m.mark} · $
                {money(m.amount)}
                {m.note && <span>{m.note}</span>}
                {m.pendingMode ? (
                  tx('转移审批中', 'Pending approval')
                ) : m.revokedAt ? (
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

type InboxRow = Decision &
  ReviewView & { execution?: Preview; note: string; createdAt: string; requester: string };
type Decide = (r: InboxRow, action: 'approve' | 'reject', assignments: Record<string, string>) => Promise<void>;
const cents = (value: string) => Math.round(Number(value) * 100);
const dollars = (n: number) => '$' + (n / 100).toFixed(2);
function ReviewPanel({ r, tx, decide, busy }: { r: InboxRow; tx: Text; decide: Decide; busy: boolean }) {
  const [choices, choose] = useState<Record<string, string>>({});
  const reasons: Record<string, string> = {
    SIGNATURE: tx('请先完成或取消关联收据的签名。', 'Complete or cancel the pending signature first.'),
    REVIEW: tx('请先处理收据或明细的修改、删除申请。', 'Resolve pending edits or deletions first.'),
    FROZEN: tx('资金已冻结，解除后可继续审批。', 'Resume after the funds are released.'),
    TRANSFER: tx('请先核对关联的余额转移。', 'Review related balance transfers first.'),
    IDENTITY: tx('订单或客户标识已变化，不能批准。请核对原申请与当前记录。', 'Order or customer changed. Compare the original and current identities before closing.'),
    ZERO: tx('当前份额已为零，请拒绝并结束本申请。', 'Nothing left to transfer. Reject to close this request.'),
    SURPLUS: tx('历史多付或分配冲突，请先核对收据。', 'Review historical surplus or conflicting allocations.'),
    REVOKED: tx('此份额已撤销。', 'This share has already been revoked.'),
    OWNERSHIP: tx('请核对付款归属后继续。', 'Verify payment ownership before proceeding.'),
    INSUFFICIENT: tx(
      '当前可转额度不足，请拒绝后按新金额重新申请。',
      'Insufficient share. Reject and apply again for the available amount.',
    ),
  };
  const routes: Record<string, string> = {
    HANDOVER: tx('业务交接', 'Handover'),
    OWNER: tx('当前业务负责人', 'Current business owner'),
    MANAGER: tx('管理上级接管', 'Reassigned to manager'),
    ROOT: tx('一级管理员接管', 'Reassigned to primary administrator'),
  };
  const p = r.preview;
  const entries = r.entries;
  const delta = entries.reduce((total, e) => {
    const to = choices[e.id] || e.defaultId;
    return total + (to === e.from ? 0 : to === r.targetId ? cents(e.amount) : -cents(e.amount));
  }, 0);
  const targetPaid = delta + cents(r.applied);
  const relocated = r.legacy && r.full ? cents(r.originalDue) + targetPaid : cents(r.amount);
  const transfer = r.legacy ? relocated : 0;
  const projected = delta === 0 ? r.projected : null;
  const targetDue = projected ? cents(projected.targetDue) : cents(r.targetDue) + transfer - delta;
  const originalDue = projected ? cents(projected.originalDue) : cents(r.originalDue) - transfer + delta;
  const unconfirmed = entries.some((e) => e.uncertain && !choices[e.id]);
  const inheritedSurplus = projected ? cents(projected.inheritedSurplus) : 0;
  const overflow = r.financial && (originalDue < 0 || targetDue < -inheritedSurplus ||
    targetPaid > relocated + inheritedSurplus || targetPaid < 0);
  const later = entries.filter((e) => e.laterPayment && (choices[e.id] || e.defaultId) === r.targetId);
  const refundCents = r.legacy ? later.reduce((n, e) => n + cents(e.amount), 0) : cents(r.returned);
  const reject = () => {
    if (
      refundCents > 0 &&
      !window.confirm(
        tx('确认拒绝本次订单转移？', 'Reject this relocation?') +
          '\n' +
          r.targetMark +
          ' · ' +
          (r.legacy ? later.length : r.returnCount) +
          tx(' 笔收款', ' payment(s)') +
          ' · $' +
          (refundCents / 100).toFixed(2) +
          '\n' +
          tx('款项将转入付款客户的预付款池，不自动抵扣其他欠款。原欠款恢复至 ', 'Credit returns to the payer’s deposit pool without settling other debts. Debt returns to ') +
          r.originalMark,
      )
    )
      return;
    void decide(r, 'reject', r.legacy ? choices : {});
  };
  return (
    <div className="space-y-3 pb-5 text-sm tabular-nums">
      <p>
        {tx('原申请人', 'Requested by')} {r.requester} · {formatAppDateTime(r.createdAt)}
        {r.note && ' · ' + r.note}
      </p>
      {r.route && (
        <p>
          {tx('当前负责人', 'Now assigned to')} {r.owner} · {routes[r.route]}
          {r.routedAt && ' · ' + formatAppDateTime(r.routedAt)}
        </p>
      )}
      {(!r.changed || !r.financial) && <Summary tx={tx} p={r.execution ?? p} />}
      {r.changed && (
        <div className="space-y-2">
          <p role="status" className="font-medium text-amber-900 dark:text-amber-300">
            {r.legacy
              ? tx('历史申请，请核实下列付款归属', 'Earlier request. Verify payments below.')
              : tx('账务或资料已更新，请核对后确认', 'Details changed. Review before approving.')}
          </p>
          <div className="grid grid-cols-[auto_1fr_1fr] gap-2 rounded-lg bg-muted p-3 text-right">
            <span />
            <b>{tx('申请时', 'Requested')}</b>
            <b>{tx('当前', 'Now')}</b>
            {[
              [tx('订单总额', 'Total'), dollars(p.orderAmount ? cents(p.orderAmount) : cents(p.previousDue) + cents(p.previousPaid)), r.orderAmount],
              [tx('已付', 'Paid'), '$' + p.previousPaid, r.currentPaid],
              [tx('未付', 'Due'), '$' + p.previousDue, r.currentDue],
            ].map(([label, before, now]) => (
              <div key={label} className="contents">
                <span className="text-left">{label}</span>
                <span>{before}</span>
                <strong>${now}</strong>
              </div>
            ))}
          </div>
        </div>
      )}
      {!!entries.length && (
        <fieldset disabled={busy || !r.canReview} className="min-w-0">
          <legend className="font-medium">
            {r.legacy ? tx('相关收据', 'Related receipts') : tx('审批期间新增收据', 'Payments during review')} ·{' '}
            {entries.length}
          </legend>
          {entries.map((e) => (
            <div key={e.id} className="flex flex-wrap items-center justify-between gap-2 border-b py-2">
              <span>
                {e.no} · ${e.amount} ·{' '}
                {(choices[e.id] || e.defaultId) === r.originalId ? r.originalMark : r.targetMark}
              </span>
              {e.editable && (
                <select
                  aria-label={tx('付款归属 ', 'Assign payment ') + e.no}
                  className="min-h-11 max-w-full rounded-md border bg-background px-2"
                  value={choices[e.id] ?? (e.uncertain ? '' : e.defaultId)}
                  onChange={(ev) => choose({ ...choices, [e.id]: ev.target.value })}
                >
                  {e.uncertain && (
                    <option value="" disabled>
                      {tx('请确认归属', 'Confirm buyer')}
                    </option>
                  )}
                  <option value={r.originalId}>{r.originalMark}</option>
                  <option value={r.targetId}>{r.targetMark}</option>
                </select>
              )}
            </div>
          ))}
          {entries.some((e) => e.editable) && (
            <p className="mt-2 text-muted-foreground">
              {tx('仅调整账务归属，不修改收据票面或签名。', 'Changes accounting only, not the signed receipt.')}
            </p>
          )}
        </fieldset>
      )}
      {r.financial && (
        <div className="space-y-1 rounded-lg border p-3">
          <b>
            {tx('批准后', 'After approval')} · {tx('转移金额', 'Share')} {dollars(relocated)}
          </b>
          {delta !== 0 && <p>{tx('以下未付金额尚未扣除审批时适用的尾差', 'Balances below are before rounding at approval.')}</p>}
          <div>
            {r.originalMark} · {tx('剩余欠款', 'Due')} {dollars(originalDue)}
          </div>
          <div>
            {r.targetMark} · {tx('本次已付', 'Applied here')} {dollars(targetPaid)} · {tx('剩余欠款', 'Due')}{' '}
            {dollars(targetDue)}
          </div>
        </div>
      )}
      {cents(r.releasedAtReprice ?? '0.00') > 0 && (
        <p>{r.targetMark} · {tx('改价时已释放，不重复退回', 'Released at repricing, not returned again')}: ${r.releasedAtReprice}</p>
      )}
      {refundCents > 0 && !unconfirmed && r.canReject && (
        <p>{tx('拒绝后转入预付款池', 'Return to deposit pool on rejection')}: {r.targetMark} · {dollars(refundCents)}</p>
      )}
      {(r.hold || overflow) && (
        <p role="alert" className="text-destructive">
          {r.hold ? reasons[r.hold] : tx('分配金额超过可用份额', 'Payment exceeds available share')}
          {r.hold === 'IDENTITY' && <span className="block">
            {p.orderNo} / {p.originalMark} / {p.targetMark} → {r.orderNo} / {r.originalMark} / {r.targetMark}
          </span>}
          {!!r.problemReceipts?.length && <span className="block">{tx('需核实收据', 'Verify receipts')}: {r.problemReceipts.join(', ')}</span>}
        </p>
      )}
      {r.canReview && (
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            className="min-h-11"
            disabled={busy || (r.legacy && unconfirmed) || !r.canReject}
            variant="outline"
            onClick={reject}
          >
            {tx('拒绝', 'Reject')}
          </Button>
          <Button
            className="min-h-11 h-auto whitespace-normal"
            disabled={busy || !!r.hold || unconfirmed || overflow}
            onClick={() => void decide(r, 'approve', choices)}
          >
            {r.changed ? tx('确认最新账务并批准', 'Confirm and approve') : tx('批准', 'Approve')}
          </Button>
        </div>
      )}
    </div>
  );
}

export function RelocationInbox({ tx }: { tx: Text }) {
  const [rows, setRows] = useState<InboxRow[] | null>(null);
  const [error, setError] = useState('');
  const [busy, wait] = useState(false);
  const [version, reload] = useState(0);
  useEffect(() => {
    let live = true;
    wait(true);
    void apiCall('order-relocation?action=inbox', { cache: 'no-store' })
      .then((r) => {
        if (!Array.isArray(r.data)) throw r;
        if (live) setRows(r.data);
      })
      .catch((e) => {
        if (live) {
          setRows(null);
          setError(getApiErrorMessage(e, '加载失败 / Failed to load'));
        }
      })
      .finally(() => {
        if (live) wait(false);
      });
    return () => {
      live = false;
    };
  }, [version]);
  const decide: Decide = async (r, action, assignments) => {
    wait(true);
    setError('');
    try {
      const result = await post({ action, requestId: r.requestId, reviewRevision: r.reviewRevision, assignments });
      if (result?.status !== (action === 'approve' ? 'APPLIED' : 'REJECTED')) throw result;
      invalidateLedgerData();
      setRows((current) => current?.filter((i) => i.requestId !== r.requestId) ?? null);
    } catch (e) {
      setError(getApiErrorMessage(e, tx('请核对刷新后的账务', 'Check the refreshed amounts')));
    } finally {
      reload((n) => n + 1);
    }
  };
  return (
    <ApprovalSection
      title={tx('订单转移审批', 'Order relocations')}
      icon={ArrowLeftRight}
      pending={rows?.length ?? null}
      alert={error}
    >
      <div className="flex items-center justify-between px-4">
        <span className="text-sm text-muted-foreground">
          {!rows
            ? tx('加载中…', 'Loading…')
            : !rows.length
              ? tx('暂无待审批的订单转移', 'No pending order relocations')
              : tx('转移审批中', 'Pending approval')}
        </span>
        <Button
          disabled={busy}
          variant="ghost"
          onClick={() => {
            setError('');
            reload((n) => n + 1);
          }}
        >
          {tx('刷新账务', 'Refresh amounts')}
        </Button>
      </div>
      {rows?.map((r, i) => (
        <details
          key={r.requestId}
          open={i === 0}
          className="group border-b px-4 last:border-b-0 sm:px-6 [overflow-wrap:anywhere]"
        >
          <summary className="flex cursor-pointer list-none items-center gap-3 py-4 focus-visible:outline-ring">
            <span className="min-w-0 flex-1">
              <strong>{r.preview.orderNo}</strong>
              <span className="mt-1 block text-sm text-muted-foreground">
                {descriptions(tx)[r.preview.kind as Operation]} · {r.originalMark} → {r.targetMark}
              </span>
            </span>
            <span className="font-semibold tabular-nums">${money(r.amount)}</span>
            <ChevronDown aria-hidden className="size-4 shrink-0 group-open:rotate-180" />
          </summary>
          <ReviewPanel key={r.reviewRevision} {...{ tx, r, busy, decide }} />
        </details>
      ))}
    </ApprovalSection>
  );
}
