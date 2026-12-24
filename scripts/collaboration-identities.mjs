// Offline operator command. No network identity endpoint can import, relink or elevate old users.
import { createHash, randomBytes } from 'node:crypto';
import { Socket } from 'node:net';
import { openSync, readFileSync, fstatSync, closeSync, constants, writeFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';

const text = z.string().min(1).max(191).refine(s=>s===s.trim()&&!/[\u0000-\u001f]/u.test(s));
const source = z.strictObject({
  localId:text,username:text,role:text,active:z.boolean(),modules:z.array(text),
});
const decision = z.strictObject({
  localId:text,principalType:z.enum(['INTERNAL','FACTORY']),shared:z.boolean(),displayName:text,
  existingUserId:text.optional(),parentId:text.optional(),
  credentialMode:z.literal('W_SCRYPT_V1').optional(),preserveAccessSource:z.literal(true).optional(),
});
const manifest = z.strictObject({
  operatorId:text,accounts:z.array(source).min(1),decisions:z.array(decision),
});
const hash = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical = name=>name.normalize('NFKC').trim().toLowerCase();
const select = {id:true,email:true,name:true,role:true,level:true,parentId:true,sessionVersion:true,disabledAt:true,
  ledgerAccess:true,contAccess:true,collaborationExplicit:true,collaborationFactory:true,collaborationLogin:true,collaborationLegacyId:true};
const kind = 'collaboration.mapping.v1';

// An operator supplies an already verified, stopped-source batch over an inherited pipe.
// Never read it on preview or replay, or include it in the manifest, audit or receipt.
async function transferredPasswords(input) {
  const requested=input.decisions.filter(d=>d.credentialMode);
  const passwords=new Map();
  if (!requested.length) return passwords;
  const fd=fstatSync(3);
  if (!fd.isFIFO() && !fd.isSocket()) throw Error();
  const pipe=new Socket({fd:3,readable:true,writable:false});
  const timer=setTimeout(()=>pipe.destroy(new Error()),5000);
  const packet=Buffer.alloc(8192);
  let offset=0;
  try {
    for await (const block of pipe) {
      if (offset+block.length>packet.length) throw Error();
      offset+=block.copy(packet,offset);
      block.fill(0);
    }
    const body=z.strictObject({
      version:z.literal('collaboration.password-transfer.v1'),
      accounts:z.array(z.strictObject({localId:text,username:text,
        saltHex:z.string().regex(/^[a-f0-9]{32}$/),digestHex:z.string().regex(/^[a-f0-9]{128}$/),
      })).length(requested.length),
    }).parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(packet.subarray(0,offset))));
    for(const row of body.accounts) {
      if(passwords.has(row.localId) || !requested.some(d=>d.localId===row.localId) ||
        !input.accounts.some(a=>a.localId===row.localId && a.username===row.username)) throw Error();
      passwords.set(row.localId,'w1:'+row.saltHex+':'+row.digestHex);
    }
    return passwords;
  } finally {
    clearTimeout(timer);
    pipe.destroy();
    packet.fill(0);
  }
}

function readProtected(file) {
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const st=fstatSync(fd);
    if (!st.isFile() || st.uid!==process.getuid() || (st.mode & 0o077) || st.nlink!==1) throw Error();
    return manifest.parse(JSON.parse(readFileSync(fd,'utf8')));
  } finally {closeSync(fd);}
}

function plan(input,users) {
  const byId=new Map(users.map(u=>[u.id,u]));
  const admin=byId.get(input.operatorId);
  if (!admin?.ledgerAccess || admin.role!=='ADMIN' || admin.level!==1 || admin.parentId || admin.disabledAt) throw Error();
  function tree(u) {
    const path=[];
    while (u && u.parentId) {
      const parent=byId.get(u.parentId);
      if (!parent || parent.level>=u.level || parent.role==='USER') return null;
      path.push(parent.id);
      u=parent;
    }
    return u?.id===admin.id ? path : null;
  }
  const issues=[],rows=[];
  const preserveBatch=input.decisions.some(d=>d.credentialMode || d.preserveAccessSource);
  for (const item of input.accounts) {
    const localId=item.localId;
    const flag=code=>issues.push({localId,code});
    const choices=input.decisions.filter(d=>d.localId===localId);
    if (choices.length!==1) {flag('REVIEW_REQUIRED');continue;}
    const d=choices[0];
    const factory=d.principalType==='FACTORY';
    const target=byId.get(d.existingUserId),parent=byId.get(d.parentId);
    const login=canonical(item.username);
    if (input.accounts.filter(a=>a.localId===localId).length!==1) flag('DUPLICATE_ID');
    if (input.accounts.filter(a=>canonical(a.username)===login).length!==1) flag('DUPLICATE_LOGIN');
    if (d.shared) flag('SHARED_ACCOUNT');
    if (preserveBatch && !d.credentialMode && !d.preserveAccessSource) flag('MISSING_PRESERVATION_DECISION');
    if (!!d.existingUserId===!!d.parentId) flag('CHOOSE_ONE_TARGET');
    if (d.credentialMode && (d.existingUserId || factory || item.role!=='editor' || !item.active ||
      d.parentId!==admin.id || !/^[a-zA-Z0-9_.-]{3,64}$/.test(item.username))) flag('INVALID_CREDENTIAL_TARGET');
    if (d.preserveAccessSource && (!target || factory || item.role!=='admin' || !item.active ||
      target.role!=='ADMIN' || ![1,2].includes(target.level) || !(target.contAccess||target.collaborationExplicit)))
      flag('INVALID_EXISTING_MANAGER');
    if (d.existingUserId) {
      if (!target || !tree(target) || target.collaborationFactory!==factory) flag('IDENTITY_MISMATCH');
      if (target && item.active===!!target.disabledAt) flag('DISABLED_CONFLICT');
      if (input.decisions.filter(x=>x.existingUserId===d.existingUserId).length!==1) flag('DUPLICATE_TARGET');
      if (target?.collaborationLegacyId || target?.collaborationLogin) flag('ALREADY_BOUND');
    } else if (!parent || parent.disabledAt || !tree(parent) || parent.role==='USER' || parent.level>=4) flag('INVALID_MANAGER');
    if (users.some(u=>u.collaborationLegacyId===localId)) flag('LEGACY_ID_TAKEN');
    if (users.some(u=>u.id!==d.existingUserId &&
        (canonical(u.email)===login || (u.collaborationLogin && canonical(u.collaborationLogin)===login)))) flag('LOGIN_TAKEN');
    const sameName=users.some(u=>u.id!==d.existingUserId && u.name && canonical(u.name)===canonical(d.displayName)) ||
      input.decisions.some(x=>x.localId!==localId && canonical(x.displayName)===canonical(d.displayName));
    rows.push({localId,staffId:target?.id??null,sameName,active:item.active,firstReset:!target&&!d.credentialMode,
      ...(d.credentialMode?{credentialMode:d.credentialMode}:{}),
      principalType:d.principalType,role:target?.role??'USER',management:target?tree(target):parent?[parent.id,...(tree(parent)??[])]:null,
      ledgerAccess:target?.ledgerAccess??false,contAccess:target?.contAccess??false,
      explicitBefore:target?.collaborationExplicit??false,explicitAfter:d.preserveAccessSource?target?.collaborationExplicit:true,
      moduleCount:item.modules.length});
  }
  if (input.decisions.some(d=>!input.accounts.some(a=>a.localId===d.localId))) issues.push({code:'UNEXPECTED_MAPPING'});
  return {issues,rows,revision:hash({input,users,rows,kind,policy:'preservation-v1'})};
}

async function execute(tx,input,approval) {
  if (approval) await tx.$queryRaw`SELECT id FROM User ORDER BY id FOR UPDATE`;
  const users=await tx.user.findMany({select,orderBy:{id:'asc'}});
  const preview=plan(input,users);
  const actorId=input.operatorId;
  const id=hash([kind,input]);
  const receipt=await tx.mutationIntent.findUnique({where:{id}});
  if (receipt) {
    if (receipt.kind!==kind || !receipt.completed || receipt.actorId!==actorId ||
        (approval && approval!==receipt.fingerprint) ||
        !receipt.result.every(row=>users.some(u=>u.id===row.staffId && u.collaborationLegacyId===row.localId))) throw Error();
    return {status:'ALREADY_APPLIED',mapping:receipt.result};
  }
  // Confirm uniqueness using the database collation, not just JavaScript equality.
  for (const row of preview.rows) {
    const {username}=input.accounts.find(a=>a.localId===row.localId);
    const conflict=await tx.user.findFirst({where:{OR:[{email:username},{collaborationLogin:username}],
      ...(row.staffId?{id:{not:row.staffId}}:{})},select:{id:true}});
    if (conflict && !preview.issues.some(i=>i.localId===row.localId&&i.code==='LOGIN_TAKEN'))
      preview.issues.push({localId:row.localId,code:'LOGIN_TAKEN'});
  }
  if (preview.issues.length || !approval) return {status:preview.issues.length?'BLOCKED':'READY',...preview};
  if (approval!==preview.revision) throw Error();
  const passwords=await transferredPasswords(input);
  const mapping=[];
  for (const row of preview.rows) {
    const {localId}=row;
    const d=input.decisions.find(x=>x.localId===localId);
    const {username}=input.accounts.find(a=>a.localId===localId);
    const binding={collaborationLegacyId:localId,collaborationExplicit:row.explicitAfter};
    if (d.credentialMode && !passwords.has(localId)) throw Error();
    const target=row.staffId ?
      await tx.user.update({where:{id:row.staffId},data:{...binding,collaborationLogin:username,sessionVersion:{increment:1}},select}) :
      await tx.user.create({data:{...binding,collaborationFactory:d.principalType==='FACTORY',email:username,name:d.displayName,
        role:'USER',level:4,parentId:d.parentId,createdById:actorId,ledgerAccess:false,contAccess:false,
        password:passwords.get(localId)??('!reset-required:'+randomBytes(32).toString('hex')),disabledAt:row.active?null:new Date()},select});
    if (target.ledgerAccess!==row.ledgerAccess || target.contAccess!==row.contAccess ||
        !!target.disabledAt===row.active || target.collaborationLegacyId!==localId ||
        target.collaborationExplicit!==row.explicitAfter) throw Error();
    await tx.auditLog.create({data:{actorId,action:'collaboration.identity.bound',targetType:'USER',targetId:target.id,
      metadata:{approval,firstReset:row.firstReset,legacyIdHash:hash(localId)}}});
    mapping.push({localId,staffId:target.id,verified:true});
  }
  await tx.mutationIntent.create({data:{id,kind,actorId,completed:true,fingerprint:approval,result:mapping}});
  return {status:'APPLIED',mapping};
}

async function main() {
  const [mode,source,destination,approval]=process.argv.slice(2);
  if (!process.env.DATABASE_URL || !['preview','apply'].includes(mode) ||
    (mode==='apply'?!/^[0-9a-f]{64}$/.test(approval??''):approval!==undefined)) throw Error();
  const input=readProtected(source);
  const db=new PrismaClient({log:[]});
  try {
    const result=await db.$transaction(tx=>execute(tx,input,approval),{isolationLevel:'Serializable',timeout:30000});
    writeFileSync(destination,JSON.stringify(result.mapping??result),{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({status:result.status,accounts:input.accounts.length,issues:result.issues?.length,
      firstReset:result.rows?.filter(x=>x.firstReset).length,revision:result.revision}));
    if (result.status==='BLOCKED') process.exitCode=2;
  } finally {await db.$disconnect();}
}
main().catch(()=>{console.error('Identity operation stopped. Verify private input, revision and receipt before retry.');process.exitCode=1;});
