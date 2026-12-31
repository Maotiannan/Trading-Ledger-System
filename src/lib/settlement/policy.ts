import type { Prisma } from '@prisma/client';
import { createApiError } from '../api-error';
import { directory, staffSelect } from '../staff/policy';
import { DEFAULT_LIMITS, parseLimits, type Limits } from './limits';

type Reader = Pick<Prisma.TransactionClient, 'user' | 'systemSetting' | 'customer'>;
export const ruleKey = (branchId: string | null) =>
  branchId ? 'finance.settlement.branch.' + branchId : 'finance.settlement.default';

export async function readPolicy(tx: Reader) {
  const users = await tx.user.findMany({ select: staffSelect });
  const tree = directory(users);
  const settings = await tx.systemSetting.findMany({
    where: { key: { startsWith: 'finance.settlement.' } },
    select: { key: true, value: true },
  });
  const rules = new Map<string, Limits>();
  for (const s of settings) {
    const parsed = JSON.parse(s.value);
    const rule = parseLimits(parsed.minimum, parsed.maximum);
    if (!rule)
      throw createApiError({
        code: 'CONFLICT',
        status: 409,
        message: '结清规则无效 / Invalid settlement limits',
      });
    rules.set(s.key, rule);
  }
  function resolve(ownerId: string) {
    const path = tree.ancestors.get(ownerId);
    if (!path) return null;
    const branchId =
      [ownerId, ...path].find((id) => {
        const u = tree.byId.get(id);
        return u?.level === 2 && u.role === 'ADMIN';
      }) ?? null;
    return {
      ownerId,
      branchId,
      ...(rules.get(ruleKey(branchId)) ?? rules.get(ruleKey(null)) ?? DEFAULT_LIMITS),
    };
  }
  return { tree, rules, resolve };
}
export type Policy = Awaited<ReturnType<typeof readPolicy>>;
