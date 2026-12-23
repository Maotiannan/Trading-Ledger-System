import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Prisma, UserRole } from '@prisma/client';

export const sharedResources = ['productCategory','factory','piTemplate','contractTemplate','packingTemplate','letterhead','seal'];
export const resources = [...sharedResources,'product','customer','pi','contract','packing','worklist','shipment','invoice','billOfLading','finance'];
export const scopes = ['ADMIN_ONLY','OWNER_UP','TREE','BRANCH','ALL'] as const;
type Scope = typeof scopes[number];
const featureKeys = new Set(resources.flatMap(key => ['read','write','issue'].map(action=>key+'.'+action)));
export const policySchema = z.object({
  features: z.array(z.string().refine(key=>featureKeys.has(key))).max(featureKeys.size).optional(),
  visibility: z.record(z.string().refine(key=>resources.includes(key)), z.enum(scopes)).optional(),
}).strict();

export const staffSelect = {
  id:true, name:true, role:true, level:true, parentId:true, disabledAt:true,
  ledgerAccess:true, contAccess:true, sessionVersion:true, staffPolicy:true, collaborationFactory:true,
} satisfies Prisma.UserSelect;
type StaffRow = Prisma.UserGetPayload<{select:typeof staffSelect}>;
export type Staff = Omit<StaffRow,'collaborationFactory'> & {collaborationFactory?:boolean};
export function roleFeatures(role: UserRole) {
  return resources.flatMap(key => {
    const actions = ['read'];
    if (role==='ADMIN' || (role==='SALES' && !sharedResources.includes(key) && key!=='finance')) actions.push('write');
    if (role==='ADMIN') actions.push('issue');
    return actions.map(action=>key+'.'+action);
  });
}

export function directory(users: Staff[]) {
  const byId = new Map(users.map(u=>[u.id,u]));
  const ancestors = new Map<string,string[]>();
  const branches = new Map<string,string>();
  for (const user of users) {
    const path: string[] = [];
    let node = user;
    while (node.parentId) {
      const parent = byId.get(node.parentId);
      if (!parent || parent.level>=node.level) break;
      path.push(parent.id);
      node=parent;
    }
    if (node.level!==1 || node.role!=='ADMIN' || node.parentId) continue;
    ancestors.set(user.id,path);
    branches.set(user.id,path.at(-2) ?? user.id);
  }
  const revision = createHash('sha256').update(JSON.stringify(users.map(({name: _name,...rest})=>rest)
    .sort((a,b)=>a.id.localeCompare(b.id)))).digest('hex');
  return {byId, ancestors, branches, revision};
}

export function staffSnapshot(users: Staff[], userId: string) {
  // Factory identities are centrally managed, never employees or business owners in Cont.
  return siteSnapshot(users.filter(u=>!u.collaborationFactory), userId, 'contAccess');
}

export function ledgerSnapshot(users: Staff[], userId: string) {
  return siteSnapshot(users, userId, 'ledgerAccess');
}

function siteSnapshot(users: Staff[], userId: string, access: 'ledgerAccess' | 'contAccess') {
  const {byId, ancestors, branches, revision} = directory(users);
  const user = byId.get(userId);
  if (!user?.[access] || user.disabledAt || !ancestors.has(userId)) return null;
  const policy = policySchema.parse(user.staffPolicy ?? {});
  const root = users.find(u=>u.level===1 && u.role==='ADMIN' && !u.parentId);
  if (!root) return null;
  const global = policySchema.parse(root.staffPolicy ?? {}).visibility;
  const branchPolicies = users.filter(u=>u.role==='ADMIN' && u.level===2 && branches.has(u.id))
    .map(u=>({id:u.id,policy:policySchema.parse(u.staffPolicy ?? {}).visibility}));
  const visibility:Record<string,{global:Scope;branches:Record<string,Scope>}> = {};
  for (const resource of resources) {
    const rules:Record<string,Scope> = {};
    for (const branch of branchPolicies) {
      const scope = branch.policy?.[resource];
      if (scope) rules[branch.id] = scope;
    }
    visibility[resource] = {global:global?.[resource] ?? (sharedResources.includes(resource)?'ALL':'OWNER_UP'),branches:rules};
  }
  return {
    version:'staff.v1', userId, displayName:user.name || user.id, role:user.role, level:user.level, parentId:user.parentId,
    branchId:branches.get(userId)!, sessionVersion:user.sessionVersion, ledgerAccess:user.ledgerAccess, contAccess:user.contAccess,
    directoryRevision:revision, branchIdsByOwner:Object.fromEntries(branches), ancestorIds:ancestors.get(userId)!,
    ownerVisibleIds:[...ancestors].filter(([id,path])=>user.level===1 || id===userId || path.includes(userId)).map(([id])=>id),
    features:(policy.features ?? roleFeatures(user.role)).filter(key=>user.ledgerAccess || !key.startsWith('finance.')), visibility,
  };
}

export type StaffSnapshot = NonNullable<ReturnType<typeof staffSnapshot>>;
export function canWriteCredit(snapshot: StaffSnapshot, ownerId: string, salesExtended = false) {
  const editable = snapshot.role === 'ADMIN' ||
    (snapshot.role === 'SALES' && ownerId === snapshot.userId && salesExtended);
  return editable && snapshot.ledgerAccess === true && snapshot.contAccess === true &&
    snapshot.features.includes('customer.read') && snapshot.features.includes('customer.write') &&
    snapshot.features.includes('finance.read') && snapshot.features.includes('finance.write') &&
    snapshot.ownerVisibleIds.includes(ownerId) && allowsRead(snapshot, 'customer', ownerId);
}
export function allowsRead(s: StaffSnapshot, resource:string, ownerId:string) {
  if (!s.features.includes(resource+'.read') || !Object.hasOwn(s.branchIdsByOwner,ownerId)) return false;
  const branch=s.branchIdsByOwner[ownerId], rule=s.visibility[resource];
  const allowed=(scope:Scope) => {
    if (s.level===1) return true;
    switch(scope) {
      case 'ADMIN_ONLY': return s.role==='ADMIN' && s.level===2 && branch===s.branchId;
      case 'OWNER_UP': return s.ownerVisibleIds.includes(ownerId);
      case 'TREE': return s.ownerVisibleIds.includes(ownerId) || s.ancestorIds.includes(ownerId);
      case 'BRANCH': return s.branchId===branch;
      case 'ALL': return true;
      default: return false;
    }
  };
  return Boolean(rule && allowed(rule.global) && allowed(rule.branches[branch] ?? 'ALL'));
}

export function directoryOptions(users: Staff[], viewer: StaffSnapshot, search: string, managedOwnerId?: string) {
  if (managedOwnerId && !viewer.ownerVisibleIds.includes(managedOwnerId)) return null;
  const { ancestors } = directory(users);
  const term = search.trim().toLowerCase();
  return users.filter(u => !u.collaborationFactory && (!managedOwnerId || ancestors.get(u.id)?.includes(managedOwnerId)))
    .map(u => ({ userId: u.id, displayName: u.name || u.id,
      eligible: u.contAccess && !u.disabledAt && ancestors.has(u.id) }))
    .filter(u => u.displayName.toLowerCase().includes(term));
}
