import { Prisma } from '@prisma/client';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { MU_CONTRACT_PROVIDER } from '@/lib/integrations/mu-contract-constants';

// Keep the source link as a tombstone so the same PI cannot recreate a deleted row.
export const ORDER_TRACKER_ADMIN_DELETE_REASON = 'ADMIN_DELETED';

export const piSource = { provider: MU_CONTRACT_PROVIDER };

// Older takeovers also wrote MANUAL_ATTACHED. Only the actual creation
// audit links that tracker ID to a human creator, never a display number.
export async function manualAttachments(client: Pick<Prisma.TransactionClient, '$queryRaw'>, id?: string) {
  const rows = await client.$queryRaw<{ id: string }[]>`
    SELECT t.id FROM ExternalOrderSourceLink l
    JOIN OrderTracker t ON t.id = l.orderTrackerId
    WHERE l.provider = ${MU_CONTRACT_PROVIDER} AND l.linkMode = 'MANUAL_ATTACHED'
      ${id ? Prisma.sql`AND t.id = ${id}` : Prisma.empty}
      AND EXISTS (
        SELECT 1 FROM AuditLog a WHERE a.targetType = ${auditTargetTypes.ORDER_TRACKER}
          AND a.targetId = t.id AND a.actorId = t.createdBy AND a.action = ${auditActions.ORDER_TRACKER_CREATE}
      )`;
  return new Set(rows.map(row => row.id));
}

export function manualTrackerWhere(attachments: ReadonlySet<string>): Prisma.OrderTrackerWhereInput {
  return { OR: [
    { externalSourceLinks: { none: piSource } },
    { id: { in: [...attachments] }, externalSourceLinks: { some: { ...piSource, linkMode: 'MANUAL_ATTACHED' } } },
  ] };
}

// A puller's audit identity is not business custody. Implicit PI ownership
// follows the customer when that customer is handed over.
export function trackerCustodyWhere(ownerIds: string[], attachments: ReadonlySet<string>): Prisma.OrderTrackerWhereInput {
  return { OR: [
    { managedById: { in: ownerIds } },
    { managedById: null, createdBy: { in: ownerIds }, ...manualTrackerWhere(attachments),
      // After a rename to a different row, the archived shell has no PI link.
      NOT: { AND: [{ archivedAt: { not: null } }, { normalizedOrderNo: { startsWith: '\\_\\_archived\\_\\_:mu\\_contract:' } }] } },
  ] };
}
