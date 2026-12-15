import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';

const db=new PrismaClient();
const email=process.env.STAFF_BRANCH_ADMIN_EMAIL?.trim();
const args=process.argv.slice(2);
const apply=args.length===2 && args[0]==='--apply' && /^[a-f0-9]{64}$/.test(args[1]);
const issue=args.length===2 && args[0]==='--export' && /^[a-f0-9]{64}$/.test(args[1]);
const sha256=value=>createHash('sha256').update(value).digest('hex');
let bundle;
const select={id:true,level:true,parentId:true,role:true,disabledAt:true,ledgerAccess:true,contAccess:true,sessionVersion:true};
try {
  if (!email || (args.length && !apply && !issue)) throw Error();
  const result=await db.$transaction(async tx=>{
    const branch=await tx.user.findUnique({where:{email},select});
    if (!branch?.parentId || branch.level!==2) throw Error();
    const root=await tx.user.findUnique({where:{id:branch.parentId},select});
    if (!root || root.level!==1 || root.parentId) throw Error();
    const users=[root,branch];
    if (users.some(u=>u.role!=='ADMIN'||u.disabledAt||!u.ledgerAccess)) throw Error();
    const pending=users.filter(u=>!u.contAccess);
    const digest=sha256(JSON.stringify(users));
    if (issue) {
      if (pending.length || digest!==args[1]) throw Error();
      const {publicKey,privateKey}=generateKeyPairSync('ed25519');
      const iat=Math.floor(Date.now()/1000);
      const payload=Buffer.from(JSON.stringify({
        purpose:'muledger-cont-bootstrap-v1',aud:'mucont',nonce:randomUUID(),iat,exp:iat+900,
        users:users.map(({id:userId,level,parentId,role,contAccess})=>({userId,level,parentId,role,contAccess})),
      })).toString('base64url');
      const pem=publicKey.export({type:'spki',format:'pem'});
      const envelope=JSON.stringify({payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64url')});
      const metadata={mode:'export',digest,keySha256:sha256(pem),manifestSha256:sha256(envelope),expires:iat+900};
      await tx.auditLog.create({data:{action:'staff.bootstrap.export',actorId:root.id,targetType:'USER',targetId:branch.id,metadata}});
      bundle={pem,envelope};
      return metadata;
    }
    if (apply && pending.length) {
      if (digest!==args[1]) throw Error();
      for (const user of pending) {
        const changed=await tx.user.updateMany({where:{...user},data:{contAccess:true,sessionVersion:{increment:1}}});
        if(changed.count!==1) throw Error();
        await tx.auditLog.create({data:{action:'staff.bootstrap.cont',actorId:root.id,targetType:'USER',targetId:user.id,
          metadata:{mode:'operator-cli',level:user.level,contAccess:true}}});
      }
    }
    return {mode:apply?'apply':'preview',eligible:users.length,pending:pending.length,changed:apply?pending.length:0,digest};
  },{isolationLevel:'Serializable'});
  if (bundle) {
    const directory=mkdtempSync(join(tmpdir(),'staff-bootstrap-'));
    writeFileSync(join(directory,'public.pem'),bundle.pem,{mode:0o600,flag:'wx'});
    writeFileSync(join(directory,'manifest.json'),bundle.envelope,{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({...result,directory}));
  } else console.log(JSON.stringify(result));
} catch {
  console.error('No changes confirmed. Check target, hierarchy, access and preview digest.');
  process.exitCode=1;
} finally {await db.$disconnect();}
