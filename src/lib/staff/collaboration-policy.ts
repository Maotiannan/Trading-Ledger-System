import type { Prisma } from '@prisma/client';
import { directory, staffSelect, type Staff } from './policy';

export const collaborationSelect = {
  ...staffSelect, email: true, collaborationExplicit: true, collaborationFactory: true,
  collaborationLegacyId: true, collaborationLogin: true,
} satisfies Prisma.UserSelect;
export type Person = Prisma.UserGetPayload<{ select: typeof collaborationSelect }>;

export function representsStaff(user: Person): Staff {
  return {
    id: user.id, name: user.name, role: user.role, level: user.level, parentId: user.parentId,
    disabledAt: user.disabledAt, ledgerAccess: user.ledgerAccess, contAccess: user.contAccess,
    sessionVersion: user.sessionVersion, staffPolicy: user.staffPolicy, collaborationFactory: user.collaborationFactory,
  };
}

export function personView(user: Person) {
  return {
    userId: user.id, username: user.collaborationLogin ?? user.email,
    displayName: user.name || user.id, role: user.role, level: user.level, parentId: user.parentId,
    principalType: user.collaborationFactory ? 'FACTORY' as const : 'INTERNAL' as const,
    legacyUserId: user.collaborationLegacyId, active: !user.disabledAt,
  };
}

export function collaborationScope(users: Person[], id: string) {
  const { ancestors, revision } = directory(users);
  const actor = users.find(u => u.id === id);
  if (!actor || actor.disabledAt || !ancestors.has(id) || !(actor.contAccess || actor.collaborationExplicit)) return null;
  if (actor.collaborationFactory && (actor.contAccess || actor.ledgerAccess || actor.role !== 'USER' || actor.level !== 4)) return null;
  const managed = actor.collaborationFactory ? [] : users.filter(u =>
    u.id === id || ancestors.get(u.id)?.includes(id));
  const snapshot = {
    version: 'collaboration.staff.v1', ...personView(actor),
    ledgerAccess: actor.ledgerAccess, contAccess: actor.contAccess, collaborationAccess: true,
    collaborationExplicit: actor.collaborationExplicit, sessionVersion: actor.sessionVersion,
    directoryRevision: revision, ownerVisibleIds: managed.filter(u => !u.collaborationFactory).map(u => u.id),
  };
  return { actor, managed, snapshot };
}

export type CollaborationScope = NonNullable<ReturnType<typeof collaborationScope>>;

export function canHandOver({ actor, managed }: CollaborationScope, from: string, to: string) {
  const source = managed.find(u => u.id === from);
  const recipient = managed.find(u => u.id === to);
  return actor.role === 'ADMIN' && actor.level <= 2 && from !== to && !!source && !!recipient &&
    source.level > actor.level && recipient.level <= source.level &&
    !source.collaborationFactory && !recipient.collaborationFactory && !recipient.disabledAt &&
    (recipient.contAccess || recipient.collaborationExplicit);
}
