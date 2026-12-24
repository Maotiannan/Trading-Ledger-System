import { scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { User } from '@prisma/client';
import { createApiError } from '../api-error';
import type { DbTransactionClient } from '../transaction';

const derive = promisify(scrypt);
export const importedPrefix = 'w1:';

// Call under the same directory lock as the change. Never project the verifier to a client.
export async function requireUpgradedPassword(tx: DbTransactionClient, id: string) {
  if (await tx.user.count({where:{id,password:{startsWith:importedPrefix}}})) {
    throw createApiError({code:'CONFLICT',status:409,message:
      '请先由本人登录协作站升级密码格式；若提示仍在，请在协作站自行修改密码后重试。 / Sign in to Collaboration first. If still pending, change your password there.'});
  }
}
export const importScopeSelect = {
  role:true, level:true, disabledAt:true, collaborationLegacyId:true, collaborationLogin:true,
  collaborationExplicit:true, collaborationFactory:true, ledgerAccess:true, contAccess:true,
} as const;
type ImportScope = Pick<User, keyof typeof importScopeSelect>;

export function isImportedEditor(u: ImportScope) {
  return u.role === 'USER' && u.level === 4 && u.disabledAt === null &&
    !!u.collaborationLegacyId && u.collaborationLogin === null && u.collaborationExplicit &&
    !u.collaborationFactory && !u.ledgerAccess && !u.contAccess;
}

// The source stored a hex string as its UTF-8 salt, not the decoded bytes.
export async function verifyImportedPassword(u: ImportScope & {password:string}, value: string) {
  if (!isImportedEditor(u) || !value || value.length > 256) return false;
  const parts = /^w1:([0-9a-f]{32}):([0-9a-f]{128})$/.exec(u.password);
  if (!parts) return false;
  const computed = await derive(value, parts[1], 64) as Buffer;
  try {
    return timingSafeEqual(computed, Buffer.from(parts[2], 'hex'));
  } finally {
    computed.fill(0);
  }
}
