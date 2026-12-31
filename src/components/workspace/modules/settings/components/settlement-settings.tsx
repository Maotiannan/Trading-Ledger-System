'use client';

import { useEffect, useRef, useState } from 'react';
import { History, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiCall, useUiText } from '@/components/workspace/shared';
import { MAX_TOLERANCE, parseLimits, type Limits } from '@/lib/settlement/limits';
import type { changeSettlementSettings, getSettlementSettings } from '@/lib/settlement/settings';

type Model = Awaited<ReturnType<typeof getSettlementSettings>>;
type Impact = Awaited<ReturnType<typeof changeSettlementSettings>> & { reset: boolean };
const range = (limits: Limits) =>
  '[' + limits.minimum.toFixed(2) + ', ' + limits.maximum.toFixed(2) + '] USD';

export function SettlementSettings() {
  const tx = useUiText();
  const [model, setModel] = useState<Model>();
  const [index, setIndex] = useState(0);
  const [low, setLow] = useState('');
  const [high, setHigh] = useState('');
  const [impact, setImpact] = useState<Impact>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(0);
  const selected = model?.rows[index];
  const selectedId = useRef<string | null>(null);
  const valid = parseLimits(low, high);

  function display(value: Limits) {
    setLow(value.minimum.toFixed(2));
    setHigh(value.maximum.toFixed(2));
    setImpact(undefined);
    setError('');
  }

  useEffect(() => {
    let live = true;
    apiCall('settings?view=settlement', { cache: 'no-store' })
      .then((result) => {
        if (!result.success || !result.data?.rows?.length) throw new Error();
        if (live) {
          const model = result.data as Model;
          const n = Math.max(
            0,
            model.rows.findIndex((row) => row.id === selectedId.current),
          );
          setModel(model);
          display(model.rows[n].limits);
          setIndex(n);
        }
      })
      .catch(() => {
        if (live) setError('读取配置失败 / Unable to load settlement limits');
      });
    return () => {
      live = false;
    };
  }, [reload]);

  async function submit(reset: boolean, revision?: string) {
    if (!model?.canEdit || busy || !selected || (!reset && !valid)) return;
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const result = await apiCall('settings', {
        method: 'POST',
        body: JSON.stringify({
          action: revision ? 'settlement-save' : 'settlement-preview',
          branchId: selected.id,
          reset,
          revision,
          ...(!reset && { minimum: low, maximum: high }),
        }),
      });
      if (!result.success || !result.data) throw new Error(result.error?.message || result.message || '');
      if (!revision) setImpact({ ...result.data, reset });
      else {
        setSaved(true);
        setModel(undefined);
        setImpact(undefined);
        setReload((n) => n + 1);
      }
    } catch (e) {
      setImpact(undefined);
      setError(
        e instanceof Error && e.message
          ? e.message
          : tx('操作失败，请刷新后重试', 'Refresh the settings and try again'),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="settlement-settings" className="min-w-0 space-y-4 text-sm">
      <div className="font-semibold">{tx('订单结清容差', 'Settlement Tolerance')}</div>
      {error && (
        <div role="alert" className="text-destructive">
          {error}{' '}
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setModel(undefined);
              setError('');
              setReload((n) => n + 1);
            }}
          >
            {tx('刷新', 'Refresh')}
          </Button>
        </div>
      )}
      {saved && <p role="status">{tx('结清规则已保存', 'Settlement limits saved')}</p>}
      {!model && !error && <p role="status">{tx('读取中…', 'Loading…')}</p>}
      {model && selected && (
        <>
          {model.global && (
            <label className="grid min-w-0 max-w-lg grid-cols-1 gap-1">
              {tx('配置范围', 'Applies to')}
              <select
                className="h-10 w-full min-w-0 rounded-md border bg-background px-3"
                value={index}
                disabled={busy}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  selectedId.current = model.rows[n].id;
                  setIndex(n);
                  display(model.rows[n].limits);
                  setSaved(false);
                }}
              >
                {model.rows.map((row, i) => (
                  <option value={i} key={row.id ?? 'global'}>
                    {row.label ?? tx('全局默认', 'Global default')}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <strong className="tabular-nums">{range(selected.limits)}</strong>
            <span className="text-muted-foreground">
              {selected.inherited || !selected.id
                ? tx('全局默认值', 'Global default')
                : tx('分支独立设置', 'Branch override')}
            </span>
          </div>
          <p className="text-muted-foreground">
            {selected.id
              ? tx('生效范围：', 'Scope: ') +
                (selected.label || '') +
                tx(' 及其全部下属', ' and all subordinates')
              : tx('生效范围：未单独配置的管理分支', 'Scope: all branches without an override')}
          </p>
          <p>
            {tx(
              '按客户归属分支计算，包含边界。多付为负，少付为正。已结清记录不会因改设置而重开。',
              'Uses the customer’s branch, inclusive. Negative is overpaid, positive is short. Changing limits does not reopen settled balances.',
            )}
          </p>
          {model.canEdit && (
            <>
              <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
                <label className="grid min-w-0 gap-1">
                  {tx('最低余额（多付）', 'Minimum (overpayment)')} · USD
                  <Input
                    type="number"
                    step="0.01"
                    min={-MAX_TOLERANCE}
                    max="0"
                    value={low}
                    disabled={busy}
                    onChange={(e) => {
                      setImpact(undefined);
                      setSaved(false);
                      setLow(e.target.value);
                    }}
                  />
                </label>
                <label className="grid min-w-0 gap-1">
                  {tx('最高余额（少付）', 'Maximum (shortfall)')} · USD
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    max={MAX_TOLERANCE}
                    value={high}
                    disabled={busy}
                    onChange={(e) => {
                      setImpact(undefined);
                      setSaved(false);
                      setHigh(e.target.value);
                    }}
                  />
                </label>
              </div>
              <p className={valid ? 'text-muted-foreground' : 'text-destructive'}>
                {tx(
                  '下限 -40 至 0，上限 0 至 40，最多两位小数。均为 0 时关闭容差。',
                  'Minimum −40 to 0, maximum 0 to 40, up to two decimals. Set both to zero for exact payments only.',
                )}
              </p>
              {impact ? (
                <div role="status" className="space-y-2 rounded-lg border bg-muted/40 p-3">
                  <strong>
                    {impact.reset
                      ? tx('恢复上级设置', 'Restore inherited limits')
                      : tx('待生效范围', 'Proposed limits')}{' '}
                    · {range(impact.after)}
                  </strong>
                  <p>
                    {tx('预计新增结清', 'New adjustments')}: {impact.count} · {tx('少付', 'Shortfall')} $
                    {impact.shortfall} · {tx('多付', 'Overpayment')} ${impact.excess}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button disabled={busy} onClick={() => submit(impact.reset, impact.revision)}>
                      {tx('确认保存', 'Confirm save')}
                    </Button>
                    <Button variant="outline" disabled={busy} onClick={() => setImpact(undefined)}>
                      {tx('取消', 'Cancel')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button disabled={busy || !valid} onClick={() => submit(false)}>
                    {tx('预览影响', 'Preview impact')}
                  </Button>
                  {selected.id && !selected.inherited && (
                    <Button variant="outline" disabled={busy} onClick={() => submit(true)}>
                      <RotateCcw className="size-4" />
                      {tx('恢复上级设置', 'Restore inherited limits')}
                    </Button>
                  )}
                </div>
              )}
              <details>
                <summary className="cursor-pointer">
                  <History className="mr-2 inline size-4" />
                  {tx('最近修改记录', 'Recent changes')}
                </summary>
                {model.history
                  .filter((h) => h.branchId === selected.id)
                  .map((h) => (
                    <p key={h.id} className="mt-2 break-words">
                      {new Date(h.at).toLocaleString()} · {h.by} · {range(h.before)} → {range(h.after)}{' '}
                      {h.reset && tx('（继承）', '(Inherited)')}
                    </p>
                  ))}
              </details>
            </>
          )}
        </>
      )}
    </div>
  );
}
