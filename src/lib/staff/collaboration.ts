import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { createApiError } from '@/lib/api-error';
import { hashPassword, validateUser } from '@/lib/auth';
import { canCreateRole, changeCurrentUserPassword, roleLevel } from '@/lib/auth-service';
import { recordAuditEventInTransaction } from '@/lib/audit';
import { db } from '@/lib/db';
import { parseJsonRequest } from '@/lib/http-body';
import { enforceRateLimit } from '@/lib/rate-limit';
import { isUnsafePlaceholder } from '@/lib/security-config';
import { runInTransaction, type DbTransactionClient } from '@/lib/transaction';
import { StaffUnauthorized } from './credentials';
import { StaffDenied, staffSessionId } from './session';
import { allowsRead, staffSnapshot } from './policy';
import { collaborationScope, collaborationSelect, personView, representsStaff, canHandOver } from './collaboration-policy';
import { importedPrefix, importScopeSelect, isImportedEditor, verifyImportedPassword } from './collaboration-password';

const kind = 'collaboration.session.v1';
const createKind = 'collaboration.create.v1';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const id = z.string().trim().min(1).max(191);
const newPassword = z.string().min(8).refine(value => Buffer.byteLength(value) <= 72);
const account = z.strictObject({
  requestId: z.string().regex(/^[a-zA-Z0-9._:-]{8,128}$/), username: id, password: newPassword, displayName: id,
  role: z.enum(['ADMIN','SALES','USER']), principalType: z.enum(['INTERNAL','FACTORY']),
  parentId: id.optional(), legacyUserId: id.optional(),
});
const conflict = () => createApiError({code:'CONFLICT',status:409,message:'Account conflict'});

function service(request: NextRequest) {
  const key = process.env.COLLABORATION_STAFF_SERVICE_TOKEN?.trim();
  const header = request.headers.get('authorization');
  if (!key || key.length < 32 || isUnsafePlaceholder(key) ||
    Object.entries(process.env).some(([name,value]) =>
      name !== 'COLLABORATION_STAFF_SERVICE_TOKEN' && /_TOKEN$/.test(name) && value?.trim() === key) ||
    !header || !timingSafeEqual(Buffer.from(digest(header)),Buffer.from(digest('Bearer ' + key)))) throw new StaffDenied();
}

function input(request: NextRequest, login = false) {
  if (['cookie','origin','sec-fetch-site','x-staff-session','x-staff-delegation','x-staff-owner-id'].some(h=>request.headers.has(h)) ||
      request.nextUrl.search || (login && request.headers.has('x-collaboration-session'))) throw new StaffDenied();
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    throw createApiError({code:'BAD_REQUEST',status:400,message:'Expected JSON'});
  }
  return parseJsonRequest(request);
}

function sessionId(request: NextRequest) {
  try { return staffSessionId(request.headers.get('x-collaboration-session')); }
  catch { throw new StaffUnauthorized(); }
}

async function load(tx: DbTransactionClient, key: string) {
  const intent = await tx.mutationIntent.findUnique({where:{id:key}});
  if (!intent || intent.kind !== kind || intent.completed) throw new StaffUnauthorized();
  const result = z.object({version:z.number().int(),expires:z.number().int()}).parse(intent.result);
  if (result.expires <= Date.now()) throw new StaffUnauthorized();
  const users = await tx.user.findMany({select:collaborationSelect});
  const scope = collaborationScope(users, intent.actorId);
  if (!scope || result.version !== scope.snapshot.sessionVersion) throw new StaffUnauthorized();
  return { ...scope, users, expiresAt:new Date(result.expires).toISOString() };
}

// Only called after MuCont service authentication. Never mint a Cont session here.
export async function confirmCollaboration(request: NextRequest) {
  const {purpose} = z.strictObject({purpose:z.literal('declaration-materials.v1').optional()}).parse(await input(request));
  return runInTransaction(async tx => {
    const { snapshot, users, expiresAt } = await load(tx, sessionId(request));
    if (purpose) {
      if (snapshot.principalType !== 'INTERNAL') throw new StaffDenied();
      const staff = snapshot.contAccess ? staffSnapshot(users.map(representsStaff), snapshot.userId) : null;
      if (snapshot.contAccess && !staff) throw new StaffDenied();
      const canReadDocuments = staff?.features.includes('invoice.read') ?? false;
      // W authorizes the documents module. This projection proves identity and product scope only.
      return {
        version:'collaboration.declaration.v1', userId:snapshot.userId, principalType:snapshot.principalType,
        active:snapshot.active, collaborationAccess:snapshot.collaborationAccess, sessionVersion:snapshot.sessionVersion,
        directoryRevision:snapshot.directoryRevision, expiresAt, contAccess:snapshot.contAccess,
        productScope:staff ? {
          role:staff.role, level:staff.level, branchId:staff.branchId, ownerVisibleIds:staff.ownerVisibleIds,
          ancestorIds:staff.ancestorIds, branchIdsByOwner:staff.branchIdsByOwner, visibility:staff.visibility.product,
          canRead:staff.features.includes('product.read'), canReadDocuments,
          canWriteDocuments:canReadDocuments && staff.features.includes('invoice.write'),
        } : null,
      };
    }
    if (!snapshot.contAccess || snapshot.principalType !== 'INTERNAL') {
      return {...snapshot, contStaff:null, customerIds:[]};
    }
    const contStaff = staffSnapshot(users.map(representsStaff), snapshot.userId);
    if (!contStaff) throw new StaffDenied();
    const owners = users.filter(u=>allowsRead(contStaff,'customer',u.id)).map(u=>u.id);
    const rows = owners.length ? await tx.customer.findMany({
      where:{ownerId:{in:owners}},select:{id:true},orderBy:{id:'asc'},
    }) : [];
    return {...snapshot,contStaff,customerIds:rows.map(r=>r.id)};
  }, {isolationLevel:'RepeatableRead'});
}

async function login(request: NextRequest, body: unknown) {
  const {username,password} = z.strictObject({username:id,password:z.string().min(1)}).parse(body);
  const matches = await db.user.findMany({
    where:{OR:[{email:username},{collaborationLogin:username}]},
    select:{id:true,email:true,password:true,sessionVersion:true,...importScopeSelect},take:2,
  });
  const match = matches.length === 1 ? matches[0] : null;
  const staffKey = 'collaboration:' + digest(match?.id ?? username.normalize('NFKC').toLowerCase());
  await enforceRateLimit('login',request,{staffKey});
  const imported = match?.password.startsWith(importedPrefix) ? match : null;
  if (imported && !await verifyImportedPassword(imported,password)) throw new StaffUnauthorized();
  const user = imported ?? await validateUser(match?.email ?? username,password);
  if (!user || user.id !== match?.id) throw new StaffUnauthorized();
  // At the bcrypt boundary an appended suffix could become indistinguishable.
  const upgrade = imported && Buffer.byteLength(password) < 72 ? await hashPassword(password) : null;
  return runInTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM User WHERE id = ${user.id} FOR UPDATE`;
    const scope = collaborationScope(await tx.user.findMany({select:collaborationSelect}),user.id);
    if (!scope) throw new StaffDenied();
    if (scope.actor.sessionVersion !== user.sessionVersion) throw new StaffUnauthorized();
    if (imported) {
      const live = await tx.user.findUnique({where:{id:user.id},select:{password:true}});
      if (!isImportedEditor(scope.actor) || scope.actor.collaborationLegacyId !== imported.collaborationLegacyId ||
          scope.actor.email !== imported.email || live?.password !== imported.password) throw new StaffUnauthorized();
      if (upgrade) await tx.user.update({where:{id:user.id},data:{password:upgrade},select:{id:true}});
    }
    const session = randomBytes(32).toString('base64url');
    const expires = Date.now() + 30 * 86400000;
    await tx.mutationIntent.create({data:{
      id:digest(session),actorId:user.id,kind,fingerprint:digest(kind + session),result:{version:user.sessionVersion,expires},
    }});
    return {session,expiresAt:new Date(expires).toISOString(),snapshot:scope.snapshot};
  });
}

async function create(request: NextRequest, key: string, body: unknown) {
  const data = account.parse(body);
  const {actor} = await runInTransaction(tx=>load(tx,key));
  if (actor.role !== 'ADMIN' || actor.collaborationFactory) throw new StaffDenied();
  await enforceRateLimit('login',request,{staffKey:'collaboration:create:' + actor.id});
  const password = await hashPassword(data.password);
  return runInTransaction(async tx=>{
    await tx.$queryRaw`SELECT id FROM User ORDER BY id FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM MutationIntent WHERE id = ${key} FOR UPDATE`;
    const live = await load(tx,key);
    const parent = live.managed.find(u=>u.id === (data.parentId ?? actor.id));
    const factory = data.principalType === 'FACTORY';
    if (live.actor.id !== actor.id || live.actor.role !== 'ADMIN' || !parent || parent.disabledAt ||
        !canCreateRole(parent.level,parent.role,data.role) || (factory && data.role !== 'USER')) throw new StaffDenied();
    const requestId = digest(createKind + ':' + data.requestId);
    const prior = await tx.mutationIntent.findUnique({where:{id:requestId}});
    // Bind retries to the complete request without storing a reusable password verifier.
    const fingerprint = createHmac('sha256',process.env.COLLABORATION_STAFF_SERVICE_TOKEN!.trim()).update(JSON.stringify(data)).digest('hex');
    if (prior) {
      if (prior.actorId !== actor.id || prior.kind !== createKind || prior.fingerprint !== fingerprint) throw conflict();
      const target = live.managed.find(u=>u.id === prior.result);
      if (!target) throw new StaffDenied();
      return personView(target);
    }
    if (await tx.user.findUnique({where:{collaborationLogin:data.username},select:{id:true}})) throw conflict();
    const user = await tx.user.create({data:{
      email:data.username, password, name:data.displayName, role:data.role, level:roleLevel[data.role],
      parentId:parent.id, createdById:actor.id, ledgerAccess:false, contAccess:false, collaborationExplicit:true,
      collaborationFactory:factory, collaborationLegacyId:data.legacyUserId,
    }, select:collaborationSelect});
    await tx.mutationIntent.create({data:{id:requestId,kind:createKind,actorId:actor.id,fingerprint,completed:true,result:user.id}});
    await recordAuditEventInTransaction(tx,{action:'USER_CREATE',actorId:actor.id,targetType:'USER',targetId:user.id,
      metadata:{site:'collaboration',role:data.role,parentId:parent.id,principalType:data.principalType}});
    return personView(user);
  },{isolationLevel:'ReadCommitted'});
}

export async function collaborationAction(request: NextRequest, action: string) {
  service(request);
  const body = await input(request,action==='login');
  if (action==='login') return login(request,body);
  const key = sessionId(request);
  if (action==='logout') {
    z.strictObject({}).parse(body);
    await db.mutationIntent.updateMany({where:{id:key,kind,completed:false},data:{completed:true}});
    return {revoked:true};
  }
  if (action==='create') return create(request,key,body);
  if (action==='password') {
    const data = z.strictObject({oldPassword:z.string().min(1),newPassword}).parse(body);
    const { actor } = await runInTransaction(tx=>load(tx,key));
    await enforceRateLimit('login',request,{staffKey:'password:' + actor.id});
    await changeCurrentUserPassword({id:actor.id},data,async tx=>{
      await tx.$queryRaw`SELECT id FROM User WHERE id = ${actor.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM MutationIntent WHERE id = ${key} FOR UPDATE`;
      if ((await load(tx,key)).actor.id !== actor.id) throw new StaffUnauthorized();
    }, 'collaboration');
    return {success:true};
  }
  return runInTransaction(async tx=>{
    const scope = await load(tx,key);
    const {snapshot,actor,managed} = scope;
    if (action==='handoverAuthority') {
      const {fromUserId,toUserId} = z.strictObject({fromUserId:id,toUserId:id}).parse(body);
      if (!canHandOver(scope,fromUserId,toUserId)) throw new StaffDenied();
      return {allowed:true,directoryRevision:snapshot.directoryRevision};
    }
    z.strictObject({}).parse(body);
    if (action==='introspect') return snapshot;
    if (action==='directory' && actor.role==='ADMIN') {
      return {directoryRevision:snapshot.directoryRevision,users:managed.filter(u=>u.collaborationExplicit || u.contAccess).map(personView)};
    }
    throw new StaffDenied();
  },{isolationLevel:'RepeatableRead'});
}
