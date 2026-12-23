import { z } from 'zod';
import { createApiError } from '@/lib/api-error';
import { recordAuditEventInTransaction } from '@/lib/audit';
import { runInTransaction } from '@/lib/transaction';
import { delegationId, delegationKind as kind, StaffDenied, staffSession, staffSessionId } from './session';

const keyId = z.string().regex(/^[a-f0-9]{32}$/);
const create = z.strictObject({
  keyId,
  proofHash: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.iso.datetime({ precision: 0 }),
});
const revoke = z.strictObject({ keyId });
const maxLifetime = 365 * 86400 * 1000;

export async function manageDelegation(action: 'delegationCreate' | 'delegationRevoke', session: string | null, body: unknown) {
  const input = action === 'delegationCreate' ? { action, ...create.parse(body) } : { action, ...revoke.parse(body) };
  const id = delegationId(input.keyId);
  const sessionId = staffSessionId(session);
  return runInTransaction(async tx => {
    // Match password-change lock order. Recheck the live session after waiting for logout or access edits.
    const ref = await tx.mutationIntent.findUnique({ where: { id: sessionId }, select: { actorId: true } });
    if (!ref) throw new StaffDenied();
    await tx.$queryRaw`SELECT id FROM User WHERE id = ${ref.actorId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM MutationIntent WHERE id = ${sessionId} FOR UPDATE`;
    const { snapshot } = await staffSession(tx, session);
    const { userId, sessionVersion } = snapshot;
    if (userId !== ref.actorId) throw new StaffDenied();
    const audit = { actorId: userId, targetType: 'STAFF_DELEGATION', targetId: id };
    if (input.action === 'delegationCreate') {
      const expires = Date.parse(input.expiresAt);
      const now = Date.now();
      if (expires <= now || expires > now + maxLifetime) {
        throw createApiError({ code: 'BAD_REQUEST', status: 400, message: 'Invalid expiration' });
      }
      const inserted = await tx.mutationIntent.createMany({
        data: [{ id, kind, actorId: userId, fingerprint: input.proofHash, result: { version: sessionVersion, expires } }],
        skipDuplicates: true,
      });
      if (inserted.count === 0) {
        // A lost response can be retried, but never renew, replace or resurrect a key.
        const prior = await tx.mutationIntent.findUniqueOrThrow({ where: { id } });
        const data = z.object({ version: z.number(), expires: z.number() }).safeParse(prior.result);
        if (prior.kind !== kind || prior.actorId !== userId || prior.completed || prior.fingerprint !== input.proofHash ||
            !data.success || data.data.version !== sessionVersion || data.data.expires !== expires) throw new StaffDenied();
      } else {
        await recordAuditEventInTransaction(tx, { ...audit, action: 'staff.delegation.created', metadata: { expires, sessionVersion } });
      }
      return { keyId: input.keyId, userId, sessionVersion, expiresAt: input.expiresAt };
    }

    const prior = await tx.mutationIntent.findUnique({ where: { id } });
    if (!prior || prior.kind !== kind ||
        (prior.actorId !== userId && !(snapshot.level === 1 && snapshot.role === 'ADMIN'))) throw new StaffDenied();
    const changed = await tx.mutationIntent.updateMany({ where: { id, kind, completed: false }, data: { completed: true } });
    if (changed.count) {
      await recordAuditEventInTransaction(tx, { ...audit, action: 'staff.delegation.revoked', metadata: { ownerId: prior.actorId } });
    }
    return { revoked: true };
  }, { isolationLevel: 'ReadCommitted' });
}
