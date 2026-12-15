import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { parseJsonRequest } from '@/lib/http-body';
import { runInTransaction } from '@/lib/transaction';
import { authenticateService, exchangeCode, staffSession, StaffDenied } from '@/lib/staff/session';
import { handoverAuthority } from '@/lib/staff/handover';
import { canWriteCredit, allowsRead, directoryOptions, staffSelect } from '@/lib/staff/policy';

const id = z.string().min(1).max(191);
const customers = z.union([
  z.strictObject({customerIds:z.array(id).min(1).max(200)}),
  z.strictObject({search:z.string().max(191),limit:z.number().int().min(1).max(100).default(25),cursor:id.nullish()}),
]);
const headers = {'Cache-Control':'no-store'};

async function handle(request: NextRequest, action:string) {
  authenticateService(request.headers.get('authorization'));
  const body=await parseJsonRequest(request);
  if (action==='exchange') return exchangeCode(body);
  if (action==='handoverAuthority') {
    const {actorUserId,fromUserId,toUserId}=z.strictObject({actorUserId:id,fromUserId:id,toUserId:id}).parse(body);
    const users=await db.user.findMany({select:staffSelect});
    try {return {allowed:true,directoryRevision:handoverAuthority(users,actorUserId,fromUserId,toUserId)};}
    catch {throw new StaffDenied();}
  }
  return runInTransaction(async tx=>{
    const {snapshot,users,intent}=await staffSession(tx,request.headers.get('x-staff-session'));
    if (action==='introspect') return snapshot;
    if (action==='logout') {
      await tx.mutationIntent.update({where:{id:intent.id},data:{completed:true}});
      return {revoked:true};
    }
    if (action==='directory') {
      const input=z.strictObject({search:z.string().max(191).default(''),managedOwnerId:id.optional()}).parse(body);
      const options=directoryOptions(users,snapshot,input.search,input.managedOwnerId);
      if (!options) throw new StaffDenied();
      return {users:options};
    }
    if (action==='customers' || action==='customerDetail') {

      const owners=users.filter(u=>allowsRead(snapshot,'customer',u.id)).map(u=>u.id);
      if (action==='customerDetail') {
        const {customerId}=z.strictObject({customerId:id}).parse(body);
        const customer=await tx.customer.findFirst({
          where:{id:customerId,ownerId:{in:owners}},
          select:{id:true,ownerId:true,mark:true,name:true,orderName:true,phone:true,city:true,consignee:true},
        });
        if (!customer) throw new StaffDenied();
        const {ownerId: ownerUserId, ...fields} = customer;
        const setting = snapshot.role === 'SALES' ? await tx.systemSetting.findUnique({
          where: {key:'SALES_CAN_VIEW_EXTENDED_CUSTOMER_FIELDS'}, select: {value:true},
        }) : null;
        return {customer:{...fields, ownerUserId, destinationCountry:null,
          canWriteCredit:canWriteCredit(snapshot, ownerUserId, setting?.value.toLowerCase() === 'true')}};
      }
      const input=customers.parse(body);
      const limit='customerIds' in input ? input.customerIds.length : input.limit;
      const rows=await tx.customer.findMany({
        where:{ownerId:{in:owners},...('customerIds' in input ? {id:{in:input.customerIds}} : {
          ...(input.cursor ? {id:{gt:input.cursor}} : {}),
          OR:[{mark:{contains:input.search}},{name:{contains:input.search}},{orderName:{contains:input.search}}],
        })},
        select:{id:true,mark:true,name:true},orderBy:{id:'asc'},take:limit+1,
      });
      return {customers:rows.slice(0,limit),nextCursor:rows.length>limit ? rows[limit-1].id : null};
    }
    throw new StaffDenied();
  });
}

export async function POST(request:NextRequest, context:{params:Promise<{action:string}>}) {
  try {
    return NextResponse.json(await handle(request,(await context.params).action),{headers});
  } catch (error) {
    const status=error instanceof StaffDenied ? 403 : error instanceof z.ZodError ? 400 : 503;
    return NextResponse.json({error:{code:status===503?'UNAVAILABLE':status===400?'INVALID_REQUEST':'ACCESS_DENIED'}},{status,headers});
  }
}
