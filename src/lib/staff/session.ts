import { isUnsafePlaceholder } from '@/lib/security-config';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { db } from '@/lib/db';
import { runInTransaction, type DbTransactionClient } from '@/lib/transaction';
import { staffSelect, staffSnapshot, type StaffSnapshot } from './policy';

export function staffConfigured() {
  return [process.env.MUCONT_STAFF_SERVICE_TOKEN, process.env.MUCONT_STAFF_CALLBACK_URL,
    process.env.MUCONT_HANDOVER_BASE_URL, process.env.MUCONT_HANDOVER_SERVICE_TOKEN].some(value => value !== undefined);
}

export class StaffDenied extends Error {}
const digest = (value:string)=>createHash('sha256').update(value).digest('hex');
const opaque = ()=>randomBytes(32).toString('base64url');
const handle = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const record = z.object({version:z.number().int(), expires:z.number().int()});
const codeKind='staff.code.v1', sessionKind='staff.session.v1';

export function authenticateService(header:string|null) {
  const secret=process.env.MUCONT_STAFF_SERVICE_TOKEN?.trim();
  if (!secret || isUnsafePlaceholder(secret) || secret.length<32 || secret===process.env.MUCONT_HANDOVER_SERVICE_TOKEN?.trim()
    || !header || !timingSafeEqual(Buffer.from(digest(header)),Buffer.from(digest('Bearer '+secret)))) throw new StaffDenied();
}

export function callbackUrl() {
  const url=new URL(process.env.MUCONT_STAFF_CALLBACK_URL || '');
  if (url.protocol!=='https:' || url.pathname!=='/platform/auth/staff/callback' || url.search || url.hash || url.username || url.password) throw new StaffDenied();
  return url;
}

export async function authorizeCode(userId:string,version:number,challenge:string) {
  const code=opaque();
  await db.mutationIntent.create({data:{id:digest(code),actorId:userId,kind:codeKind,fingerprint:digest(handle.parse(challenge)),
    result:{version,expires:Date.now()+60000}}});
  return code;
}

async function load(tx:DbTransactionClient, id:string, kind:string, proof?: string) {
  const intent=await tx.mutationIntent.findUnique({where:{id}});
  if (!intent || intent.completed || intent.kind!==kind) throw new StaffDenied();
  if (proof !== undefined && (!/^[a-f0-9]{64}$/.test(intent.fingerprint) ||
      !timingSafeEqual(Buffer.from(intent.fingerprint), Buffer.from(digest(proof))))) throw new StaffDenied();
  const {version,expires}=record.parse(intent.result);
  if (expires<=Date.now()) throw new StaffDenied();
  const users=await tx.user.findMany({select:staffSelect});
  const snapshot=staffSnapshot(users,intent.actorId);
  if (!snapshot || version!==snapshot.sessionVersion) throw new StaffDenied();
  return {snapshot,intent,users};
}

const exchangeSchema=z.object({code:handle,codeVerifier:z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/)}).strict();
export async function exchangeCode(body:unknown) {
  const {code,codeVerifier}=exchangeSchema.parse(body);
  const challenge=createHash('sha256').update(codeVerifier).digest('base64url');
  return runInTransaction(async tx=>{
    const id=digest(code);
    const {snapshot,intent}=await load(tx,id,codeKind);
    if (intent.fingerprint!==digest(challenge)) throw new StaffDenied();
    const consumed=await tx.mutationIntent.updateMany({where:{id,kind:codeKind,completed:false},data:{completed:true}});
    if (consumed.count!==1) throw new StaffDenied();
    return issueStaffSession(tx,snapshot,id);
  });
}

export async function issueStaffSession(tx: DbTransactionClient, snapshot: StaffSnapshot, fingerprint = digest(opaque())) {
  const session = opaque(), expires = Date.now() + 7 * 86400000;
  await tx.mutationIntent.create({data:{
    id:digest(session), actorId:snapshot.userId, kind:sessionKind, fingerprint,
    result:{version:snapshot.sessionVersion, expires},
  }});
  return {session, expiresAt:new Date(expires).toISOString(), snapshot};
}

// Revocation must still work after expiry, account disablement or a lost acknowledgement.
export async function revokeStaffSession(session: string | null) {
  if (!session || !handle.safeParse(session).success) throw new StaffDenied();
  await db.mutationIntent.updateMany({
    where: { id: digest(session), kind: sessionKind, completed: false },
    data: { completed: true },
  });
  return { revoked: true };
}

export function staffSessionId(session:string|null) {
  if (!session || !handle.safeParse(session).success) throw new StaffDenied();
  return digest(session);
}

export function staffSession(tx:DbTransactionClient,session:string|null) {
  return load(tx,staffSessionId(session),sessionKind);
}

export const delegationKind = 'staff.delegation.v1';
export const delegationId = (keyId: string) => digest(delegationKind + ':' + keyId);

export function delegatedStaff(tx: DbTransactionClient, header: string) {
  const match = /^([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(header);
  if (!match) throw new StaffDenied();
  return load(tx, delegationId(match[1]), delegationKind, match[2]);
}
