import { confirmCollaboration } from '@/lib/staff/collaboration';
import { buyerListFields, buyerListSelect, buyerProfile, buyerProfileSelect } from '@/lib/integrations/mucont-customer-service';
import { normalizeOrderIdentifier } from '@/lib/order-name-kernel';
import { isApiError } from '@/lib/api-error';
import { staffCredentials, StaffUnauthorized } from '@/lib/staff/credentials';
import { manageDelegation } from '@/lib/staff/delegation';
import { financeScope } from '@/lib/staff/finance-scope';
import { listMucontOrderConflicts } from '@/lib/integrations/mucont-order-conflicts';
import { MucontInvoiceError } from '@/lib/integrations/mucont-invoice-contract';
import { previewInTransaction } from '@/lib/prepayments/service';
import { PrepaymentError } from '@/lib/prepayments/contract';
import { matchStaffOrder } from '@/lib/staff/customer-match';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { parseJsonRequest } from '@/lib/http-body';
import { runInTransaction } from '@/lib/transaction';
import { authenticateService, delegatedStaff, exchangeCode, revokeStaffSession, staffSession, StaffDenied } from '@/lib/staff/session';
import { handoverAuthority } from '@/lib/staff/handover';
import { canWriteCredit, allowsRead, directoryOptions, staffSelect } from '@/lib/staff/policy';

const id = z.string().min(1).max(191);
const customers = z.union([
  z.strictObject({orderNo:z.string().trim().min(1).max(191)}),
  z.strictObject({customerIds:z.array(id).min(1).max(200)}),
  z.strictObject({search:z.string().max(200),view:z.enum(['picker','settings']).optional(),limit:z.number().int().min(1).max(100).default(25),cursor:id.nullish()}),
]);
const headers = {'Cache-Control':'no-store'};

async function handle(request: NextRequest, action:string) {
  authenticateService(request.headers.get('authorization'));
  if (action==='collaborationIntrospect') return confirmCollaboration(request);
  if (request.headers.has('x-collaboration-session')) throw new StaffDenied();
  const delegation = request.headers.get('x-staff-delegation');
  const session = request.headers.get('x-staff-session');
  if (delegation !== null || action === 'delegationCreate' || action === 'delegationRevoke') {
    if (['cookie','origin','sec-fetch-site'].some(key => request.headers.has(key)) ||
        request.nextUrl.search || !/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
      throw new StaffDenied();
    }
    if (delegation !== null && (session !== null || !['introspect','customers','customerDetail'].includes(action))) {
      throw new StaffDenied();
    }
    if (action === 'delegationCreate' || action === 'delegationRevoke') {
      return manageDelegation(action, session, await parseJsonRequest(request));
    }
  }
  if (action === 'login' || action === 'password') return staffCredentials(request, action);
  const body=await parseJsonRequest(request);
  if (delegation !== null && action === 'introspect') z.strictObject({}).parse(body);
  if (action==='logout') {
    z.strictObject({}).parse(body);
    return revokeStaffSession(session);
  }
  if (action==='exchange') return exchangeCode(body);
  if (action==='handoverAuthority') {
    const {actorUserId,fromUserId,toUserId}=z.strictObject({actorUserId:id,fromUserId:id,toUserId:id}).parse(body);
    const users=await db.user.findMany({select:staffSelect});
    try {return {allowed:true,directoryRevision:handoverAuthority(users,actorUserId,fromUserId,toUserId)};}
    catch {throw new StaffDenied();}
  }
  return runInTransaction(async tx=>{
    const {snapshot,users}=delegation === null ? await staffSession(tx,session) : await delegatedStaff(tx,delegation);
    if (action==='orderConflicts') return listMucontOrderConflicts(body, tx, financeScope(snapshot));
    if (action==='prepaymentPreview') {
      const {schemaVersion} = z.object({schemaVersion:z.union([z.literal(2),z.literal(3)])}).parse(body);
      return previewInTransaction(tx, body, schemaVersion, financeScope(snapshot));
    }
    if (action==='introspect') return snapshot;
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
          select:{...buyerProfileSelect,ownerId:true},
        });
        if (!customer) throw new StaffDenied();
        const {ownerId: ownerUserId} = customer;
        const setting = snapshot.role === 'SALES' ? await tx.systemSetting.findUnique({
          where: {key:'SALES_CAN_VIEW_EXTENDED_CUSTOMER_FIELDS'}, select: {value:true},
        }) : null;
        return {customer:{id:customer.id,orderName:customer.orderName,...buyerProfile(customer),ownerUserId, destinationCountry:null,
          canWriteCredit:delegation === null && canWriteCredit(snapshot, ownerUserId, setting?.value.toLowerCase() === 'true')}};
      }
      const input=customers.parse(body);
      if ('orderNo' in input) return matchStaffOrder(tx, owners, input.orderNo);
      if ('customerIds' in input) {
        const rows=await tx.customer.findMany({
          where:{ownerId:{in:owners},id:{in:input.customerIds}},
          select:{id:true,mark:true,name:true},orderBy:{id:'asc'},
        });
        return {customers:rows,nextCursor:null};
      }
      const {limit,cursor}=input;
      const search=input.search.trim();
      const normalized=normalizeOrderIdentifier(search);
      const query={
        where:{ownerId:{in:owners}, ...(cursor ? {id:{gt:cursor}} : {}),
          ...(search ? {OR:[
            {mark:{contains:search}}, {name:{contains:search}}, {orderName:{contains:search}},
            {companyName:{contains:search}}, {phone:{contains:search}},
            {orderNames:{some:{orderName:{contains:search}}}},
            ...(normalized ? [{normalizedMark:{contains:normalized}},
              {orderNames:{some:{normalizedOrderName:{contains:normalized}}}}] : []),
          ]} : {}),
        },
        orderBy:{id:'asc' as const},take:limit+1,
      };
      // Permission enumeration stays lean, even for thousands of customers.
      const rows=!input.view
        ? await tx.customer.findMany({...query,select:{id:true,mark:true,name:true}})
        : (await tx.customer.findMany({...query,select:buyerListSelect})).map(row=>{
            const fields=buyerListFields(row);
            return input.view==='settings' ? {id:row.id,...fields} : {
              id:row.id,name:fields.name,mark:fields.mark,companyName:fields.companyName,orderNames:fields.orderNames,
            };
          });
      return {customers:rows.slice(0,limit),
        nextCursor:rows.length>limit ? rows[limit-1].id : null};
    }
    throw new StaffDenied();
  }, {isolationLevel:"RepeatableRead"});
}

export async function POST(request:NextRequest, context:{params:Promise<{action:string}>}) {
  try {
    return NextResponse.json(await handle(request,(await context.params).action),{headers});
  } catch (error) {
    if (error instanceof StaffUnauthorized || (isApiError(error) && error.status === 409)) {
      return NextResponse.json({error:{code:'AUTH_REQUIRED'}}, {status:401, headers});
    }
    if (isApiError(error) && error.code === 'RATE_LIMITED') {
      return NextResponse.json({error:{code:'RATE_LIMITED'}}, {status:429, headers});
    }
    if (isApiError(error) && [400, 413].includes(error.status)) {
      const code = error.code === 'INVALID_CREDENTIALS' ? 'INVALID_OLD_PASSWORD' : 'INVALID_REQUEST';
      return NextResponse.json({error:{code}}, {status:400, headers});
    }
    if (error instanceof PrepaymentError || error instanceof MucontInvoiceError) {
      const status = error.status === 403 || error.code === 'PREPAYMENT_SOURCE_CONFLICT' ? 403 : error.status;
      return NextResponse.json({error:{code:status===403?'ACCESS_DENIED':error.code}}, {status,headers});
    }
    const status=error instanceof StaffDenied ? 403 : error instanceof z.ZodError ? 400 : 503;
    return NextResponse.json({error:{code:status===503?'UNAVAILABLE':status===400?'INVALID_REQUEST':'ACCESS_DENIED'}},{status,headers});
  }
}
