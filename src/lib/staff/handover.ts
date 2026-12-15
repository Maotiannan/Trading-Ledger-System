import { isUnsafePlaceholder } from '@/lib/security-config';
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { db } from '@/lib/db';
import { createApiError } from '@/lib/api-error';
import { runInTransaction } from '@/lib/transaction';
import { recordAuditEventInTransaction } from '@/lib/audit';
import { staffSelect, staffSnapshot, type Staff } from './policy';

const counts=z.record(z.string(),z.number().int().nonnegative());
const preview=z.object({transferId:z.string(),previewHash:z.string().regex(/^[a-f0-9]{64}$/),counts});
const receipt=z.object({schemaVersion:z.literal(1),transferId:z.string(),status:z.literal('APPLIED'),counts});
const payload=z.strictObject({schemaVersion:z.literal(1),transferId:z.string().uuid(),actorUserId:z.string(),
  fromUserId:z.string(),toUserId:z.string(),directoryRevision:z.string(),previewHash:z.string(),counts});
const kind='staff.handover.v1';
const key=(id:string)=>createHash('sha256').update(kind+id).digest('hex');
const conflict=()=>createApiError({code:'CONFLICT',status:409,message:'交接状态未确认或范围已变化，请查询原操作后重试'});
const denied=()=>createApiError({code:'FORBIDDEN',status:403,message:'无权交接该范围'});

export function handoverAuthority(users:Staff[],actorId:string,from:string,to:string) {
  const actor=staffSnapshot(users,actorId);
  const source=users.find(u=>u.id===from), recipient=users.find(u=>u.id===to);
  if (!actor?.ledgerAccess || actor.role==='USER' || !source || !recipient?.contAccess || recipient.disabledAt ||
    from===to || source.level<=actor.level || recipient.level>source.level ||
    !actor.ownerVisibleIds.includes(from) || !actor.ownerVisibleIds.includes(to)) throw denied();
  return actor.directoryRevision;
}

async function call(action:'preview'|'execute'|'status',body:object) {
  const token=process.env.MUCONT_HANDOVER_SERVICE_TOKEN?.trim();
  const base=process.env.MUCONT_HANDOVER_BASE_URL;
  if (!base || !token || isUnsafePlaceholder(token) || token.length<32 || token===process.env.MUCONT_STAFF_SERVICE_TOKEN?.trim()) throw denied();
  const url=new URL('/integrations/muledger/v1/handovers/'+action,base);
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password) throw denied();
  const res=await fetch(url,{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(7000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)}).catch(()=>null);
  if (action==='status' && res?.status===404) return null;
  if (!res?.ok) throw conflict();
  return res.json();
}

export async function previewContHandover(actorUserId:string,fromUserId:string,toUserId:string) {
  const directoryRevision=handoverAuthority(await db.user.findMany({select:staffSelect}),actorUserId,fromUserId,toUserId);
  const pending=await db.mutationIntent.findMany({where:{actorId:actorUserId,kind,completed:false},orderBy:{createdAt:'desc'}});
  for (const intent of pending) {
    const prior=payload.parse(intent.result);
    if (prior.fromUserId===fromUserId && prior.toUserId===toUserId && intent.fingerprint!==prior.previewHash)
      return {requestId:prior.transferId,fingerprint:prior.previewHash,counts:prior.counts,resume:true};
  }
  const transferId=randomUUID();
  const request={schemaVersion:1,transferId,actorUserId,fromUserId,toUserId,directoryRevision};
  const result=preview.parse(await call('preview',request));
  if (result.transferId!==transferId) throw conflict();
  await db.mutationIntent.create({data:{id:key(transferId),actorId:actorUserId,kind,fingerprint:result.previewHash,
    result:{...request,...result}}});
  return {requestId:transferId,fingerprint:result.previewHash,counts:result.counts};
}

export async function confirmContHandover(actor:string,from:string,to:string,transferId:string,fingerprint:string) {
  const id=key(transferId);
  const intent=await db.mutationIntent.findUnique({where:{id}});
  if (!intent || intent.actorId!==actor || intent.kind!==kind) throw denied();
  const {counts:expected,...request}=payload.parse(intent.result);
  if (request.actorUserId!==actor || request.fromUserId!==from || request.toUserId!==to || request.previewHash!==fingerprint) throw conflict();
  const revision=handoverAuthority(await db.user.findMany({select:staffSelect}),actor,from,to);
  if (intent.completed) return {transferId,status:'APPLIED',counts:expected};
  if (intent.fingerprint===fingerprint && request.directoryRevision!==revision) throw conflict();
  const first=await db.mutationIntent.updateMany({where:{id,completed:false,fingerprint},data:{fingerprint:key(fingerprint)}});
  let result=first.count ? null : await call('status',{transferId});
  if (!result) {
    if (request.directoryRevision!==revision) {
      // Nothing was applied remotely. Allow a fresh preview, not a second
      // execution with a stale delegation.
      await db.mutationIntent.updateMany({where:{id,completed:false,fingerprint:key(fingerprint)},data:{fingerprint}});
      throw conflict();
    }
    result=await call('execute',request);
  }
  const applied=receipt.parse(result);
  if (applied.transferId!==transferId || Object.keys(expected).length!==Object.keys(applied.counts).length ||
    Object.entries(expected).some(([k,n])=>applied.counts[k]!==n)) throw conflict();
  await runInTransaction(async tx=>{
    const changed=await tx.mutationIntent.updateMany({where:{id,completed:false},data:{completed:true}});
    if (changed.count) await recordAuditEventInTransaction(tx,{action:'staff.cont.handover',actorId:actor,targetType:'USER',
      targetId:from,metadata:{...request,counts:applied.counts}});
  });
  return applied;
}
