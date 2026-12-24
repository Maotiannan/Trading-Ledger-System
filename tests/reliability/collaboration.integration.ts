import {staffSessionId} from '@/lib/staff/session';
import declaration from '../fixtures/collaboration-declaration-v1.json';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { POST as callW } from '@/app/api/integrations/collaboration/v1/staff/[action]/route';
import { POST as callC } from '@/app/api/integrations/mucont/v1/staff/[action]/route';
import { POST as callL } from '@/app/api/auth/route';
import { manageAccess } from '@/lib/staff/management';
import { listManagedUsers } from '@/lib/auth-read-service';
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
const materials = (session:string,status=200) =>
  call('collaborationIntrospect',declaration.request,status,headers(session),true);

test('a narrow proof binds the live collaboration user, not an employee login or a document grant',async()=>{
  const {session,snapshot,expiresAt}=await login(staff);
  const result=await materials(session);
  expect(Object.keys(result).sort()).toEqual(Object.keys(declaration.invoiceReadOnly).sort());
  expect(Object.keys(result.productScope).sort()).toEqual(Object.keys(declaration.invoiceReadOnly.productScope).sort());
  expect(result).toEqual({
    version:'collaboration.declaration.v1',userId:staff,principalType:'INTERNAL',active:true,collaborationAccess:true,
    sessionVersion:snapshot.sessionVersion,directoryRevision:snapshot.directoryRevision,expiresAt,contAccess:true,
    productScope:{role:'USER',level:4,branchId:manager,ownerVisibleIds:[staff],ancestorIds:[manager,key],
      branchIdsByOwner:expect.any(Object),visibility:{global:'OWNER_UP',branches:{}},
      canRead:true,canReadDocuments:true,canWriteDocuments:false},
  });
  const h=headers(session);
  await call('collaborationIntrospect',{purpose:'declaration-materials.v1',write:true},400,h,true);
  await call('collaborationIntrospect',{purpose:'declaration-materials.v1'},403,{...h,Cookie:'test'},true);
  await materials((await login(factory)).session,403);
  await call('logout',{},200,h);
  await materials(session,401);
});

test.each([['short', 'a'.repeat(71)],['exact','a'.repeat(72)],['wide','甲'.repeat(24)],['long','甲'.repeat(25)]])(
  'blocks only incompatible grants during credential upgrade: %s',async(label,secret)=>{
    const id=randomUUID(), salt=randomBytes(16).toString('hex');
    await db.user.create({data:{id,email:id,password:'w1:'+salt+':'+scryptSync(secret,salt,64).toString('hex'),
      role:'USER',level:4,parentId:root.id,collaborationExplicit:true,ledgerAccess:false,contAccess:false,
      collaborationLegacyId:randomUUID()}});
    const pending=async()=> (await listManagedUsers(root)).data.find(u=>u.id===id);
    const edit=async(values:object)=>{
      const before=await manageAccess(root,id,'staff-read',null,null);
      if(!('settings' in before)) throw Error();
      return manageAccess(root,id,'staff-save',{...before.settings,...values},before.revision);
    };
    const promote=()=>updateManagedUserRole(root,{userId:id,role:'SALES'});
    expect(await pending()).toMatchObject({passwordUpgradePending:true});
    for(const change of [promote,()=>edit({ledgerAccess:true}),()=>edit({contAccess:true})])
      await expect(change()).rejects.toMatchObject({status:409});
    await edit({parentId:manager});
    await call('login',{username:id,password:secret+'x'},401);
    const {session}=await call('login',{username:id,password:secret});
    expect(await materials(session)).toMatchObject({userId:id,productScope:null,contAccess:false});
    if(label!=='short'){
      await expect(promote()).rejects.toMatchObject({status:409});
      await call('login',{username:id,password:secret+'x'},401);
      await call('password',{oldPassword:secret,newPassword:randomUUID()},200,headers(session));
      await materials(session,401);
    }
    expect(await pending()).not.toHaveProperty('passwordUpgradePending');
    await promote();
    await edit({contAccess:true});
    await materials(session,401);
    await deleteManagedUser(root,id);
  },
);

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
  await materials(user.session,401);
  await reactivateManagedUser(root,a.userId);
  await call('introspect',{},401,headers(user.session));
  await materials(user.session,401);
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
  await materials(s.session,401);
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

test('approved collaboration import keeps existing grants and authenticates both password lengths centrally',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'collaboration-preserve-'));
  const accounts=['admin','editor','admin','editor'].map((role,i)=>({
    role,localId:randomUUID(),username:'legacy-'+i+'-'+key,active:true,modules:[],
  }));
  const decisions=accounts.map(({localId,username,role},i)=>({
    localId,displayName:username,shared:false,principalType:'INTERNAL',
    ...(role==='admin'?{existingUserId:i===0?key:manager,preserveAccessSource:true}:
      {parentId:key,credentialMode:'W_SCRYPT_V1'}),
  }));
  const data={operatorId:key,accounts,decisions};
  const secrets=[randomUUID(),'綜'.repeat(25)+randomUUID()];
  const editors=[accounts[1],accounts[3]];
  const packet={version:'collaboration.password-transfer.v1',accounts:editors.map(({localId,username},i)=>{
    const saltHex=randomBytes(16).toString('hex');
    return {localId,username,saltHex,digestHex:scryptSync(secrets[i],saltHex,64).toString('hex')};
  })};
  const clean=(value:string)=>expect([...secrets,...packet.accounts.flatMap(a=>[a.saltHex,a.digestHex])]
    .some(s=>value.includes(s))).toBe(false);
  const run=async(code:number,revision?:string,material?:unknown,manifest:unknown=data)=>{
    const input=join(dir,randomUUID()),output=join(dir,randomUUID());
    writeFileSync(input,JSON.stringify(manifest),{mode:0o600});
    const child=spawn(process.execPath,['scripts/collaboration-identities.mjs',revision?'apply':'preview',
      input,output,...(revision?[revision]:[])],{stdio:['ignore','pipe','pipe',material?'pipe':'ignore']});
    const ended=once(child,'close');
    let log='';
    for(const stream of [child.stdout,child.stderr]) stream?.on('data',b=>{log+=b;});
    if(material) (child.stdio[3] as Writable).end(JSON.stringify(material));
    expect((await ended)[0]).toBe(code);
    clean(log);
    if(code===1) return;
    const result=readFileSync(output,'utf8');
    clean(result);
    return JSON.parse(result);
  };
  const lookup=(i:number)=>db.user.findUniqueOrThrow({where:{email:editors[i].username}});
  const signIn=(i:number,value=secrets[i],status=200)=>call('login',{username:editors[i].username,password:value},status);
  try {
    const invalid=decisions.map((d,i)=>i===3?{...d,credentialMode:undefined}:d);
    await run(2,undefined,undefined,{...data,decisions:invalid});
    const ready=await run(0);
    expect(ready.status).toBe('READY');
    expect(ready.rows.map((r:{firstReset:boolean,explicitAfter:boolean})=>[r.firstReset,r.explicitAfter]))
      .toEqual([[false,false],[false,true],[false,false],[false,true]]);
    await run(1,ready.revision);
    await run(1,ready.revision,{...packet,accounts:[packet.accounts[0],packet.accounts[0]]});
    await run(1,ready.revision,{...packet,accounts:packet.accounts.map(r=>({...r,username:'other'}))});
    expect(await db.user.count({where:{collaborationLegacyId:{in:accounts.map(x=>x.localId)}}})).toBe(0);
    const links=await run(0,ready.revision,packet);
    expect(links).toHaveLength(4);
    for(const i of [0,2]){
      const {snapshot}=await login(accounts[i].username);
      expect(snapshot).toMatchObject({userId:i===0?key:manager,collaborationExplicit:false,contAccess:true});
    }
    const ids=links.map((r:{staffId:string})=>r.staffId);
    const audit=await db.auditLog.findMany({where:{targetId:{in:ids},action:'collaboration.identity.bound'}});
    expect(audit).toHaveLength(4);
    clean(JSON.stringify([audit,await db.mutationIntent.findFirstOrThrow({where:{fingerprint:ready.revision}})]));
    await signIn(0,randomUUID(),401);
    await signIn(1,secrets[1].slice(0,-1),401);
    for(const i of [0,1]){
      expect((await lookup(i)).password.startsWith('w1:')).toBe(true);
      const {snapshot,session}=await signIn(i);
      expect(snapshot).toMatchObject({ledgerAccess:false,contAccess:false,level:4,parentId:key,collaborationExplicit:true});
      expect(await proof(session)).toMatchObject({customerIds:[],contStaff:null});
      const credentials={email:editors[i].username,password:secrets[i]};
      await call('login',credentials,i===0?403:401,{},true);
      const res=await callL(new NextRequest('https://ledger.example.test/api/auth',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'login',...credentials})}));
      expect(res.status).toBe(401);
    }
    expect((await lookup(0)).password.startsWith('$2')).toBe(true);
    expect((await lookup(1)).password.startsWith('w1:')).toBe(true);
    const {session}=await signIn(1);
    const next=randomUUID();
    await call('password',{oldPassword:secrets[1],newPassword:next},200,headers(session));
    await call('introspect',{},401,headers(session));
    expect((await lookup(1)).password.startsWith('$2')).toBe(true);
    expect(await run(0,ready.revision)).toEqual(links);
    await signIn(0);
    await signIn(1,secrets[1],401);
    await signIn(1,next);
    await deleteManagedUser(root,(await lookup(1)).id);
    await signIn(1,next,401);
  } finally {rmSync(dir,{recursive:true,force:true});}
},45000);
