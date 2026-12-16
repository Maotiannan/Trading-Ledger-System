import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/integrations/mucont/v1/staff/[action]/route';
import { POST as ledger } from '@/app/api/auth/route';
import { db } from '@/lib/db';
import { hashPassword } from '@/lib/auth';
import { getCurrentUser } from '@/lib/request-auth';
import { createSessionToken } from '@/lib/session';
import { authorizeCode } from '@/lib/staff/session';
import { resetRateLimitStore } from '@/lib/rate-limit';
import fixture from '../fixtures/staff-v1.json';

const service = randomBytes(32).toString('hex');
const secret = randomUUID();
const next = randomUUID();
const root = randomUUID();
const base = 'https://ledger.example.test';
const user = (id: string) => ({id, email:id+'@example.test'});
const dual = user(randomUUID()), cont = user(randomUUID()), local = user(randomUUID());
const credentials = (email:string, password:string = secret) => ({email,password});
const change = {oldPassword:secret,newPassword:next};

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL || '');
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/muledger_reliability_test' ||
      process.env.MULEDGER_RELIABILITY_ISOLATED !== 'true') throw Error('Isolated database required');
  process.env.MUCONT_STAFF_SERVICE_TOKEN = service;
  const password = await hashPassword(secret);
  await db.user.create({data:{...user(root),role:'ADMIN',level:1,password}});
  for (const who of [dual,cont,local]) {
    await db.user.create({data:{...who,role:'SALES',level:3,parentId:root,password,
      ledgerAccess:who!==cont,contAccess:who!==local}});
  }
});
afterAll(() => db.$disconnect());
beforeEach(resetRateLimitStore);

async function call(action:string, body:unknown, status:number, session?:string, extra:Record<string,string>={}) {
  const request = new NextRequest(base+fixture.backchannel.base+action,{method:'POST',headers:{
    'Content-Type':'application/json', Authorization:'Bearer '+service,
    ...(session ? {'X-Staff-Session':session} : {}), ...extra,
  },body:typeof body === 'string' ? body : JSON.stringify(body)});
  const response = await POST(request,{params:Promise.resolve({action})});
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.has('set-cookie')).toBe(false);
  const data = await response.json();
  if (status!==200) expect(Object.keys(data.error)).toEqual(['code']);
  expect([secret,next,service].some(value=>JSON.stringify(data).includes(value))).toBe(false);
  return data;
}
function browser(id:string) {
  return new NextRequest(base,{headers:{cookie:'tls_session='+createSessionToken(id)}});
}

test('service only: rejects browser context, malformed input, wrong credentials and extra identity',async()=>{
  const input=credentials(dual.email);
  const denied: Record<string,string>[] = [{Authorization:''},{Origin:base},{Cookie:'tls_session=example'},{'Sec-Fetch-Site':'same-origin'}];
  for (const headers of denied) {
    await call('login',input,403,undefined,headers);
  }
  await call('login',input,403,'untrusted');
  await call('login','{',400);
  await call('login',{...input,userId:local.id},400);
  await call('login',credentials(dual.email,'wrong'),401);
  await call('login',credentials(local.email),403);
  await call('password',change,401);
});

test('Cont-only has no Ledger access; logout is local on both sites, old exchange stays compatible',async()=>{
  const r=await call('login',credentials(cont.email),200);
  expect(Object.keys(r).sort()).toEqual(Object.keys(fixture.backchannel.exchange.response).sort());
  expect(r.snapshot.userId).toBe(cont.id);
  expect(r.snapshot.ledgerAccess).toBe(false);
  expect(r.snapshot.features.some((k:string)=>k.startsWith('finance.'))).toBe(false);
  expect(await getCurrentUser(browser(cont.id))).toBeNull();
  const req=browser(local.id);
  await ledger(new NextRequest(base+'/api/auth',{method:'POST',headers:req.headers,body:JSON.stringify({action:'logout'})}));
  await call('introspect',{},200,r.session);
  const other = await call('login',credentials(cont.email),200);
  await Promise.all([call('logout',{},200,r.session), call('logout',{},200,r.session)]);
  await call('introspect',{},403,r.session);
  await call('introspect',{},200,other.session);
  const id = createHash('sha256').update(other.session).digest('hex');
  await db.mutationIntent.update({where:{id},data:{result:{version:0,expires:Date.now()-1}}});
  await call('introspect',{},403,other.session);
  await call('logout',{},200,other.session);
  expect((await db.mutationIntent.findUniqueOrThrow({where:{id}})).completed).toBe(true);
  await call('password',change,401,r.session);
  expect((await getCurrentUser(req))?.id).toBe(local.id);
  const verifier=randomBytes(32).toString('base64url');
  const code=await authorizeCode(cont.id,0,createHash('sha256').update(verifier).digest('base64url'));
  const legacy=await call('exchange',{code,codeVerifier:verifier},200);
  await call('introspect',{},200,legacy.session);
  await call('exchange',{code,codeVerifier:verifier},403);
  await db.user.update({where:{id:cont.id},data:{disabledAt:new Date()}});
  await call('introspect',{},403,legacy.session);
  await call('logout',{},200,legacy.session);
  await call('logout',{},200,legacy.session);
  await call('login',credentials(cont.email),401);
});

test('one password change revokes both sites, competing calls have one winner and a single audit',async()=>{
  const login=async()=> (await call('login',credentials(dual.email),200)).session;
  const one=await login(),two=await login();
  const browserSession=browser(dual.id);
  expect((await getCurrentUser(browserSession))?.id).toBe(dual.id);
  await call('password',{...change,userId:cont.id},400,one);
  await call('password',{...change,newPassword:'short'},400,one);
  await call('password',{...change,oldPassword:'incorrect'},400,one);
  const results=await Promise.all([one,two].map(session=>POST(new NextRequest(base+fixture.backchannel.base+'password',{
    method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+service,'x-staff-session':session},
    body:JSON.stringify(change),
  }),{params:Promise.resolve({action:'password'})})));
  expect(results.map(r=>r.status).sort()).toEqual([200,401]);
  expect(await results.find(r=>r.status===200)!.json()).toEqual(fixture.backchannel.password.response);
  expect(await getCurrentUser(browserSession)).toBeNull();
  await call('introspect',{},403,one);
  await call('password',change,401,two);
  await call('login',credentials(dual.email),401);
  const fresh=await call('login',credentials(dual.email,next),200);
  expect(fresh.snapshot.sessionVersion).toBe(1);
  expect(await db.auditLog.count({where:{action:'USER_PASSWORD_CHANGE',actorId:dual.id,targetId:dual.id}})).toBe(1);
  await db.user.update({where:{id:dual.id},data:{contAccess:false,sessionVersion:{increment:1}}});
  await call('password',change,401,fresh.session);
  await call('login',credentials(dual.email,next),403);
});
