import { createApiError } from '@/lib/api-error';
import type { CurrentUser } from '@/lib/request-auth';
import type { DbTransactionClient } from '@/lib/transaction';

// All management writes use the same lock order as staff-save. A move of
// any intermediate manager can change authority over both endpoints.
export async function lockManagedAccount(tx: DbTransactionClient, actor: CurrentUser, targetId: string, allowSelf = false) {
  const rows = await tx.$queryRaw<Array<Pick<CurrentUser,'id'|'parentId'|'level'|'role'> & {
    disabledAt: Date | null; ledgerAccess: boolean; contAccess: boolean; sessionVersion: number
    collaborationExplicit: boolean; collaborationFactory: boolean
  }>>`SELECT id, parentId, level, role, disabledAt, ledgerAccess, contAccess, sessionVersion,
    collaborationExplicit, collaborationFactory FROM User ORDER BY id FOR UPDATE`;
  const byId = new Map(rows.map(row => [row.id, row]));
  const manager = byId.get(actor.id), target = byId.get(targetId);
  let node = target;
  while (node && node.id !== actor.id && node.parentId) {
    const parent = byId.get(node.parentId);
    if (!parent || parent.level >= node.level || parent.role === 'USER') break;
    node = parent;
  }
  if (!manager?.ledgerAccess || manager.disabledAt || manager.level !== actor.level || manager.role !== actor.role ||
      manager.role === 'USER' || (actor.sessionVersion !== undefined && actor.sessionVersion !== manager.sessionVersion) ||
      !target || node?.id !== manager.id || (!allowSelf && target.id === manager.id)) {
    throw createApiError({ code:'FORBIDDEN', status:403, message:'管理范围已变化，请重新登录并核对账号' });
  }
  return { target, manager, byId, rows };
}
