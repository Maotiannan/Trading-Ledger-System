import { Prisma } from '@prisma/client';
import { createApiError } from '../api-error';
import { recordAuditEventInTransaction } from '../audit';
import type { CurrentUser } from '../request-auth';
import { runFinancialTransaction, runInTransaction } from '../transaction';
import { DEFAULT_LIMITS, parseLimits, type Limits } from './limits';
import { readPolicy, ruleKey, type Policy } from './policy';
import { applyAdjustments, digest, planAdjustments, summarize } from './reconcile';

const invalid = () =>
  createApiError({ code: 'BAD_REQUEST', status: 400, message: '请检查结清上下限 / Check settlement limits' });
const denied = () =>
  createApiError({ code: 'FORBIDDEN', status: 403, message: '无权修改该分支 / Branch access denied' });
const changed = () =>
  createApiError({
    code: 'CONFLICT',
    status: 409,
    message: '配置或账务已变化，请重新预览 / Review the changed settings or payments',
  });
const action = 'finance.settlement.settings';
function access(policy: Policy, user: CurrentUser) {
  const actor = policy.tree.byId.get(user.id);
  const rule = policy.resolve(user.id);
  if (
    !actor ||
    actor.disabledAt ||
    !actor.ledgerAccess ||
    !rule ||
    actor.role !== user.role ||
    actor.level !== user.level ||
    (user.sessionVersion !== undefined && actor.sessionVersion !== user.sessionVersion)
  )
    throw denied();
  const admin = actor.role === 'ADMIN';
  const global = admin && actor.level === 1;
  const branch = admin && actor.level === 2 && rule.branchId === actor.id;
  const options = global
    ? [
        null,
        ...[...policy.tree.byId.values()]
          .filter(
            (u) =>
              u.role === 'ADMIN' &&
              u.level === 2 &&
              u.ledgerAccess &&
              !u.disabledAt &&
              policy.resolve(u.id)?.branchId === u.id,
          )
          .map((u) => u.id),
      ]
    : [rule.branchId];
  return { canEdit: global || branch, global, options };
}

export async function getSettlementSettings(user: CurrentUser) {
  return runInTransaction(
    async (tx) => {
      const policy = await readPolicy(tx);
      const { canEdit, global, options } = access(policy, user);
      const base = policy.rules.get(ruleKey(null)) ?? DEFAULT_LIMITS;
      const rows = options.map((id) => {
        const own = policy.rules.get(ruleKey(id));
        return {
          id,
          label: id ? policy.tree.byId.get(id)?.name || id : null,
          limits: own ?? base,
          inherited: !!id && !own,
        };
      });
      const logs = canEdit
        ? await tx.auditLog.findMany({
            where: { action, targetType: 'SETTLEMENT_LIMITS', targetId: { in: options.map(ruleKey) } },
            select: {
              id: true,
              targetId: true,
              createdAt: true,
              actor: { select: { name: true } },
              metadata: true,
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
          })
        : [];
      return {
        canEdit,
        global,
        rows,
        history: logs.map((l) => {
          const data = l.metadata as { before: Limits; after: Limits; reset: boolean };
          return {
            id: l.id,
            branchId: options.find((id) => ruleKey(id) === l.targetId) ?? null,
            at: l.createdAt.toISOString(),
            by: l.actor.name,
            before: data.before,
            after: data.after,
            reset: data.reset,
          };
        }),
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

export async function changeSettlementSettings(user: CurrentUser, body: Record<string, unknown>) {
  const commit = body.action === 'settlement-save';
  const branchId = body.branchId;
  const reset = body.reset === true;
  if (branchId !== null && (typeof branchId !== 'string' || !branchId)) throw invalid();
  if (
    (body.reset !== undefined && typeof body.reset !== 'boolean') ||
    (reset && (!branchId || 'minimum' in body || 'maximum' in body))
  )
    throw invalid();
  const limits = reset ? null : parseLimits(body.minimum, body.maximum);
  if (!reset && !limits) throw invalid();
  return runFinancialTransaction(async (tx) => {
    const ids = [...new Set([user.id, ...(branchId ? [branchId] : [])])].sort();
    if (commit)
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM User WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
      );
    const policy = await readPolicy(tx);
    const { canEdit, options } = access(policy, user);
    if (!canEdit || !options.includes(branchId)) throw denied();
    const key = ruleKey(branchId);
    const previous = policy.rules.get(key);
    const base = policy.rules.get(ruleKey(null)) ?? DEFAULT_LIMITS;
    const before = previous ?? base;
    const after = limits ?? base;
    if (limits) policy.rules.set(key, limits);
    else policy.rules.delete(key);
    const changes = await planAdjustments(tx, null, 'POLICY', {
      policy,
      applies: (id) => (branchId ? id === branchId : !id || !policy.rules.has(ruleKey(id))),
    });
    const impact = summarize(changes);
    const revision = digest([user.id, key, previous, base, limits, policy.tree.revision, impact.revision]);
    const result = { ...impact, revision, after, committed: commit };
    if (!commit) return result;
    if (body.revision !== revision) throw changed();
    if (
      !impact.count &&
      (reset ? !previous : previous?.minimum === after.minimum && previous?.maximum === after.maximum)
    )
      return result;
    if (reset) await tx.systemSetting.deleteMany({ where: { key } });
    else {
      const data = { value: JSON.stringify(after), updatedBy: user.id };
      await tx.systemSetting.upsert({ where: { key }, create: { key, ...data }, update: data });
    }
    await applyAdjustments(tx, changes);
    await recordAuditEventInTransaction(tx, {
      action,
      actorId: user.id,
      targetType: 'SETTLEMENT_LIMITS',
      targetId: key,
      metadata: { before, after, reset, overrideBefore: !!previous, impact },
    });
    return result;
  });
}
