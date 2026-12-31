import { z } from 'zod';
import { requireUpgradedPassword } from './collaboration-password';
import { createApiError } from '@/lib/api-error';
import { recordAuditEventInTransaction } from '@/lib/audit';
import type { CurrentUser } from '@/lib/request-auth';
import { runInTransaction, runFinancialTransaction } from '@/lib/transaction';
import { allowsRead, directory, policySchema, resources, roleFeatures, scopes, sharedResources, staffSelect, staffSnapshot, type Staff } from './policy';

const settings = z.strictObject({
  ledgerAccess:z.boolean(), contAccess:z.boolean(), collaborationExplicit:z.boolean().optional(),
  parentId:z.string().min(1).nullable(), policy:policySchema,
});
const denied = () => createApiError({code:'FORBIDDEN',status:403,message:'无权调整该账号或权限范围'});
const changed = () => createApiError({code:'CONFLICT',status:409,message:'人员目录已变化，请重新打开并预览'});

type SiteStaff = Staff & {collaborationExplicit?:boolean; collaborationFactory?:boolean};
export function accessDraft(users: SiteStaff[], actorId:string, targetId:string, input?:unknown) {
  const {byId,ancestors,revision}=directory(users);
  const actor=users.find(u=>u.id===actorId), target=users.find(u=>u.id===targetId);
  const self=actorId===targetId;
  if (!actor || !target || actor.disabledAt || !actor.ledgerAccess || actor.role!=='ADMIN'
    || !ancestors.has(actorId) || (!self && !ancestors.get(targetId)?.includes(actorId))) throw denied();
  const policy=policySchema.parse(target.staffPolicy ?? {});
  const current={ledgerAccess:target.ledgerAccess,contAccess:target.contAccess,
    collaborationExplicit:target.collaborationExplicit??false,parentId:target.parentId,policy};
  const parsed=settings.safeParse(input ?? current);
  if (!parsed.success) throw denied();
  // A pre-upgrade browser omits this field. Do not revoke independent access on its behalf.
  const next={...parsed.data,collaborationExplicit:parsed.data.collaborationExplicit??current.collaborationExplicit};
  const canGrantCollaboration=actor.level===1 || !!actor.collaborationExplicit || actor.contAccess;
  if (current.collaborationExplicit!==next.collaborationExplicit && (self || !canGrantCollaboration)) throw denied();
  if (target.collaborationFactory && (next.ledgerAccess || next.contAccess || !next.collaborationExplicit)) throw denied();
  const canEditScope=self && actor.level<=2;
  if (self && (next.parentId!==target.parentId || next.ledgerAccess!==target.ledgerAccess ||
    next.contAccess!==target.contAccess || JSON.stringify(next.policy.features)!==JSON.stringify(policy.features))) throw denied();
  if (!canEditScope && JSON.stringify(next.policy.visibility)!==JSON.stringify(policy.visibility)) throw denied();
  if (!self) {
    const parent=next.parentId && byId.get(next.parentId);
    if (!parent || parent.level>=target.level || parent.role==='USER' ||
      (parent.disabledAt && next.parentId!==target.parentId) ||
      (parent.id!==actorId && !ancestors.get(parent.id)?.includes(actorId))) throw denied();
    if (!next.ledgerAccess && !next.contAccess && !next.collaborationExplicit) throw denied();
    if (actor.level!==1) {
      const grants=policySchema.parse(actor.staffPolicy??{}).features ?? roleFeatures(actor.role);
      if ((!actor.contAccess && next.contAccess!==target.contAccess) ||
        (next.policy.features ?? roleFeatures(target.role)).some(key=>!grants.includes(key))) throw denied();
    }
  }
  const root=users.find(u=>u.level===1 && u.role==='ADMIN' && !u.parentId);
  const global=policySchema.parse(root?.staffPolicy??{}).visibility;
  const defaults=Object.fromEntries(resources.map(key=>[key,sharedResources.includes(key)?'ALL':'OWNER_UP']));
  const choices=Object.fromEntries(resources.map(key=>{
    const ceiling=global?.[key] ?? defaults[key];
    return [key,scopes.filter(rule=>actor.level===1 || rule===ceiling || rule==='ADMIN_ONLY' || ceiling==='ALL' ||
      (rule==='OWNER_UP' && ['TREE','BRANCH'].includes(ceiling)))];
  }));
  if (self && actor.level===2 && Object.entries(next.policy.visibility??{}).some(([k,v])=>!choices[k].includes(v))) throw denied();
  const after=users.map(u=>u.id===targetId ? {...u,ledgerAccess:next.ledgerAccess,contAccess:next.contAccess,
    parentId:next.parentId,staffPolicy:next.policy} : u);
  const view=staffSnapshot(after,targetId);
  const owners=users.filter(u=>actor.level===1 || u.id===actorId || ancestors.get(u.id)?.includes(actorId));
  const impact=Object.fromEntries(resources.map(key=>[key,{employees:0,added:0,removed:0}]));
  if (input) for (const employee of owners) {
    if (employee.level===1 || employee.disabledAt) continue;
    const previous=staffSnapshot(users,employee.id);
    const updated=staffSnapshot(after,employee.id);
    for (const key of resources) {
      let changed=false;
      for (const owner of owners) {
        const was=previous ? allowsRead(previous,key,owner.id) : false;
        const now=updated ? allowsRead(updated,key,owner.id) : false;
        if (was===now) continue;
        changed=true;
        if (now) impact[key].added++;
        else impact[key].removed++;
      }
      if (changed) impact[key].employees++;
    }
  }
  return {revision,settings:next,canEditScope,canEditAccount:!self,canGrantCollaboration,
    factory:!!target.collaborationFactory,resources,scopes,defaults,choices,impact,
    template:roleFeatures(target.role),visibleOwnerCounts:Object.fromEntries(resources.map(key=>[key,
      view ? owners.filter(u=>allowsRead(view,key,u.id)).length : 0]))};
}

export async function manageAccess(actor:CurrentUser,targetId:string,action:string,input:unknown,revision:unknown) {
  const save=action==='staff-save';
  const transaction = save ? runFinancialTransaction : runInTransaction;
  return transaction(async tx=>{
    if (save) await tx.$queryRaw`SELECT id FROM User ORDER BY id FOR UPDATE`;
    const users=await tx.user.findMany({select:{...staffSelect,collaborationExplicit:true,collaborationFactory:true}});
    if (actor.sessionVersion!==undefined && users.find(u=>u.id===actor.id)?.sessionVersion!==actor.sessionVersion) throw denied();
    const before=accessDraft(users,actor.id,targetId);
    if (action==='staff-read') return before;
    if (revision!==before.revision || !input) throw changed();
    const preview=accessDraft(users,actor.id,targetId,input);
    const next=preview.settings, current=before.settings;
    if ((!current.ledgerAccess && next.ledgerAccess) || (!current.contAccess && next.contAccess)) {
      await requireUpgradedPassword(tx,targetId);
    }
    if (!save) return preview;
    const {policy,...values}=preview.settings;
    await tx.user.update({where:{id:targetId},data:{...values,staffPolicy:policy,sessionVersion:{increment:1}}});
    await recordAuditEventInTransaction(tx,{action:'staff.access.changed',actorId:actor.id,targetType:'USER',targetId,
      metadata:{before:before.settings,after:preview.settings}});
    return {saved:true};
  });
}
