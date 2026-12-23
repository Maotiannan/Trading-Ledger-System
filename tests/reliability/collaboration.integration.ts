import {staffSessionId} from '@/lib/staff/session';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { POST as callW } from '@/app/api/integrations/collaboration/v1/staff/[action]/route';
import { POST as callC } from '@/app/api/integrations/mucont/v1/staff/[action]/route';
import { POST as callL } from '@/app/api/auth/route';
import { manageAccess } from '@/lib/staff/management';
import { createManagedUser, deleteManagedUser, resetManagedUserPassword, updateManagedUserRole } from '@/lib/auth-service';
import { reactivateManagedUser } from '@/lib/account-handover-service';
import { db } from '@/lib/db';
import { hashPassword } from '@/lib/auth';
import { resetRateLimitStore } from '@/lib/rate-limit';

const service = randomBytes(32).toString('hex'), cont = randomBytes(32).toString('hex');
const password = randomUUID(), key = randomUUID();
const root = {id:key, name:key, email:key, level:1, role:'ADMIN' as const,parentId:null,createdById:null,ledgerAccess:true};
const manager = key+'m', staff = key+'s', other = key+'o', factory = key+'f', local = key+'l';
const headers = (s:string)=>({'X-Collaboration-Session':s});
beforeAll(async()=>{
  const url = new URL(process.env.DATABASE_URL||'');
  if (url.hostname!=='127.0.0.1' || url.pathname!=='/muledger_reliability_test' ||
      process.env.MULEDGER_RELIABILITY_ISOLATED!=='true') throw Error('Requires synthetic database');
  process.env.COLLABORATION_STAFF_SERVICE_TOKEN=service;
  process.env.MUCONT_STAFF_SERVICE_TOKEN=cont;
  const hash=await hashPassword(password);
  await db.user.create({data:{...root,password:hash,contAccess:true}});
  for(const id of [manager,staff,other,factory,local]){
    const admin=id===manager;
    await db.user.create({data:{id,email:id,password:hash,name:'Same',parentId:id===other || admin?key:manager,
      role:admin?'ADMIN':'USER',level:admin?2:4,ledgerAccess:id===local || admin,
      contAccess:[manager,staff,other].includes(id),collaborationExplicit:id===factory,collaborationFactory:id===factory}});
  }
  for(const id of [staff,other]) await db.customer.create({data:{id,ownerId:id,createdBy:id,
    name:'Synthetic',mark:id,normalizedMark:id,orderName:id,phone:'',city:''}});
});
beforeEach(resetRateLimitStore);
afterAll(()=>db.$disconnect());
async function call(action:string, body:unknown, expected=200, extra:Record<string,string>={}, c=false){
  const request=new NextRequest('https://ledger.example.test/',{method:'POST',headers:{
    'Content-Type':'application/json',Authorization:'Bearer '+(c?cont:service),...extra},body:JSON.stringify(body)});
  const response=await (c?callC:callW)(request,{params:Promise.resolve({action})});
  const data=await response.json();
  expect({action,status:response.status,code:data.error?.code}).toMatchObject({status:expected});
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.has('set-cookie')).toBe(false);
  expect([service,cont,password].some(x=>JSON.stringify(data).includes(x))).toBe(false);
  return data;
}
const login=(username:string,status=200)=>call('login',{username,password},status);
const proof=(session:string)=>call('collaborationIntrospect',{},200,headers(session),true);

test('employee scope, factory isolation, no browser, delegation, mixed credentials or cross-site handles',async()=>{
  const {session,snapshot}=await login(staff);
  expect(snapshot).toMatchObject({userId:staff,collaborationExplicit:false,contAccess:true,ownerVisibleIds:[staff]});
  expect(snapshot).not.toHaveProperty('customerIds');
  expect(await proof(session)).toMatchObject({contStaff:{version:'staff.v1',userId:staff},customerIds:[staff]});
  const forbidden:Record<string,string>[]=[{Cookie:'test'},{Authorization:'Bearer '+cont},{'X-Staff-Session':session},{'X-Staff-Delegation':'test'}];
  for(const extra of forbidden){
    await call('introspect',{},403,{...headers(session),...extra});
  }
  await call('introspect',{},403,{'X-Staff-Session':session},true);
  await call('introspect',{},403,headers(session),true);
  await call('directory',{},403,headers(session));
  await login(local,403);
  const f=await login(factory);
  expect(f.snapshot).toMatchObject({ownerVisibleIds:[],principalType:'FACTORY',ledgerAccess:false,contAccess:false});
  expect(await proof(f.session)).toMatchObject({contStaff:null,customerIds:[]});
  await call('login',{email:factory,password},403,{},true);
  const ledger=await callL(new NextRequest('https://ledger.example.test/api/auth',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action:'login',email:factory,password})}));
  expect(ledger.status).toBe(401);
  await expect(updateManagedUserRole(root,{userId:factory,role:'SALES'})).rejects.toThrow();
  const {session:employee}=await call('login',{email:staff,password},200,{},true);
  await call('introspect',{},401,headers(employee));
  for(let n=0;n<2;n++) await call('logout',{},200,headers(session));
  await call('introspect',{},401,headers(session));
  await call('introspect',{},200,{'X-Staff-Session':employee},true);
});

test('manager creates only within branch, retries once; live handover scope, disable and password invalidation',async()=>{
  const h=headers((await login(manager)).session);
  const payload={requestId:randomUUID(),displayName:'Same',username:key+'new',role:'USER',principalType:'INTERNAL',password};
  await call('create',{...payload,ledgerAccess:true},400,h);
  await call('create',{...payload,parentId:key},403,h);
  const [a,b]=await Promise.all([call('create',payload,200,h),call('create',payload,200,h)]);
  expect(a).toEqual(b);
  await call('create',{...payload,password:randomUUID()},409,h);
  expect((await call('directory',{},200,h)).users.map((u:{userId:string})=>u.userId)).not.toContain(other);
  expect(await call('handoverAuthority',{fromUserId:staff,toUserId:a.userId},200,h)).toMatchObject({allowed:true});
  await call('handoverAuthority',{fromUserId:other,toUserId:a.userId},403,h);
  await call('handoverAuthority',{fromUserId:staff,toUserId:factory},403,h);
  const user=await login(payload.username);
  expect(await proof(user.session)).toMatchObject({contStaff:null,customerIds:[]});
  await deleteManagedUser(root,a.userId);
  await call('introspect',{},401,headers(user.session));
  await reactivateManagedUser(root,a.userId);
  await call('introspect',{},401,headers(user.session));
  const s=(await login(payload.username)).session;
  await call('password',{oldPassword:password,newPassword:randomUUID()},200,headers(s));
  await call('introspect',{},401,headers(s));
  await login(payload.username,401);
});

test('revoking Cont removes derived access only; a stale browser cannot erase independent grants',async()=>{
  const user=await createManagedUser(root,{email:randomUUID(),password,role:'USER',contAccess:true});
  const id=user.data.id;
  const change=async (values:object)=>{
    const before=await manageAccess(root,id,'staff-read',null,null);
    if (!('settings' in before)) throw Error();
    const {ledgerAccess,parentId,policy,contAccess}=before.settings;
    return manageAccess(root,id,'staff-save',{ledgerAccess,parentId,policy,contAccess,...values},before.revision);
  };
  const s=await login(user.data.email);
  await change({contAccess:false});
  await call('introspect',{},401,headers(s.session));
  await login(user.data.email,403);
  await change({contAccess:true,collaborationExplicit:true});
  await change({contAccess:false,ledgerAccess:false});
  expect((await login(user.data.email)).snapshot).toMatchObject({collaborationExplicit:true,ledgerAccess:false,contAccess:false});
  await expect(change({collaborationExplicit:false})).rejects.toThrow();
});

test('offline mapping: duplicates and conflicts blocked, exact preview bound, replay and historical identity retained',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'collaboration-integration-'));
  const input=join(dir,'input');
  const data={operatorId:key,accounts:[{localId:key+'1',username:'short-'+key,role:'employee',active:true,modules:[]},
    {localId:key+'2',username:'vendor-'+key,role:'factory',active:false,modules:[]}],
    decisions:[{localId:key+'1',principalType:'INTERNAL',displayName:'Same',shared:false,existingUserId:local},
      {localId:key+'2',principalType:'FACTORY',displayName:'Same',shared:false,parentId:manager}]};
  const run=(manifest:unknown,code:number,revision?:string)=>{
    writeFileSync(input,JSON.stringify(manifest),{mode:0o600});
    const output=join(dir,randomUUID());
    const r=spawnSync(process.execPath,['scripts/collaboration-identities.mjs',revision?'apply':'preview',input,output,...(revision?[revision]:[])],
      {encoding:'utf8',env:{...process.env,DATABASE_URL:process.env.DATABASE_URL}});
    expect(r.status).toBe(code);
    return code===1?null:JSON.parse(readFileSync(output,'utf8'));
  };
  try {
    run({...data,accounts:[data.accounts[0],data.accounts[0]]},2);
    run({...data,decisions:data.decisions.map(x=>({...x,shared:true}))},2);
    const pre=run(data,0);
    expect(pre.rows[0].sameName).toBe(true);
    run(data,1,'0'.repeat(64));
    const mapping=run(data,0,pre.revision);
    expect(mapping).toEqual(run(data,0,pre.revision));
    expect(mapping[0].staffId).toBe(local);
    const old=await login(data.accounts[0].username);
    expect(old.snapshot).toMatchObject({legacyUserId:key+'1',ledgerAccess:true,contAccess:false});
    const migrated=await db.user.findUniqueOrThrow({where:{id:mapping[1].staffId}});
    expect(migrated.disabledAt).not.toBeNull();
    await resetManagedUserPassword(root,{userId:migrated.id,password});
    await login(migrated.email,401);
    await reactivateManagedUser(root,migrated.id);
    expect((await login(migrated.email)).snapshot.principalType).toBe('FACTORY');
    await expect(createManagedUser(root,{email:data.accounts[0].username,password})).rejects.toThrow();
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('collaboration sessions last 30 days with live expiry and no sliding renewal',async()=>{
  const before=Date.now();
  const {session,expiresAt,snapshot}=await login(other);
  const expires=Date.parse(expiresAt);
  expect(expires).toBeGreaterThanOrEqual(before + 30 * 86400000);
  expect(expires).toBeLessThanOrEqual(Date.now() + 30 * 86400000);
  const where={id:staffSessionId(session)};
  await db.mutationIntent.update({where,data:{createdAt:new Date(before-29*86400000)}});
  await call('introspect',{},200,headers(session));
  expect((await db.mutationIntent.findUniqueOrThrow({where})).result).toMatchObject({expires});
  await db.mutationIntent.update({where,data:{result:{expires:before-1,version:snapshot.sessionVersion}}});
  await call('introspect',{},401,headers(session));
  await call('collaborationIntrospect',{},401,headers(session),true);
});
