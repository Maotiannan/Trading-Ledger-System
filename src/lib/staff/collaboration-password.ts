import { scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { User } from '@prisma/client';

const derive = promisify(scrypt);
export const importedPrefix = 'w1:';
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
