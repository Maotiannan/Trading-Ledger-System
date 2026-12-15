import { randomUUID } from 'node:crypto';
import {StaffDenied} from '@/lib/staff/session';
import {db} from '@/lib/db';
import {previewInTransaction,previewPrepayments,reservePrepayments,readPrepaymentPlan} from '@/lib/prepayments/service';
import {acceptPrepaymentGeneration} from '@/lib/prepayments/generation';
import {listOrderTrackers} from '@/lib/order-tracker-service';
import {findOrderIdByNoOrAlias} from '@/lib/order-alias-db';
import {buildOrderVisibilityWhere,buildDetailVisibilityWhere,buildInvoiceVisibilityWhere,buildReceiptVisibilityWhere,buildSwiftVisibilityWhere} from '@/lib/resource-visibility';
import {readGroupFinance} from '@/lib/integrations/mucont-finance-trace';

beforeAll(()=>{
  const url=new URL(process.env.DATABASE_URL || '');
  if (url.hostname!=='127.0.0.1' || url.pathname!=='/muledger_reliability_test' ||
      process.env.MULEDGER_RELIABILITY_ISOLATED !== 'true') throw Error('Isolated database required');
});
afterAll(()=>db.$disconnect());

test('one shared invoice keeps same-number groups, trackers, customer scope and original deposit separate',async()=>{
  const id=randomUUID;
  const actor=await db.user.create({data:{role:'ADMIN',level:1,contAccess:true,email:id()+'@example.test',password:'disabled-fixture'}});
  process.env.MUCONT_INVOICE_ACTOR_ID=actor.id;
  const sales=async()=>db.user.create({data:{email:id()+'@example.test',password:'disabled-fixture',role:'SALES',
    level:3,contAccess:true,parentId:actor.id}});
  const a=await sales(), b=await sales(), c=await sales();
  const buyer=async(ownerId:string)=>db.customer.create({data:{ownerId,createdBy:ownerId,mark:id(),normalizedMark:id(),
    orderName:id(),name:id(),phone:'',city:''}});
  const origin=await buyer(a.id), first=await buyer(b.id), second=await buyer(c.id);
  const orderNo='S-'+id().slice(0,10);
  const pool=await db.invoice.upsert({where:{invNo:'DEPOSIT_POOL'},create:{invNo:'DEPOSIT_POOL',createdBy:a.id},update:{}});
  const original=await db.order.create({data:{orderNo,invoiceId:pool.id,amount:0,orderBalance:-90,customerId:origin.id,createdBy:a.id}});
  const paid=await db.receipt.create({data:{orderNo,orderId:original.id,customerId:origin.id,usd:90,isDeposit:true,createdBy:a.id}});
  await db.orderTracker.create({data:{orderNo,normalizedOrderNo:orderNo.toLowerCase(),createdBy:a.id,financeOrderId:original.id,customerId:origin.id}});
  const customers=[first,second].map(customer=>({
    billingGroupId:id(),receivableOwnerUserId:customer.ownerId,muledgerCustomerId:customer.id,
    goodsAmount:'50.00',freightAmount:'10.00',adjustmentAmount:'0.00',totalAmount:'60.00',
    orderRefs:[{sourceOrderNo:orderNo,displayOrderNo:orderNo,goodsAmount:'50.00',portionId:id(),
      binding:{type:'MUCONT_SHARED_ALLOCATION',id:id()},sharedSource:{sourceOwnerUserId:a.id,worklistRowId:id(),prepaymentPolicy:'EXCLUDE_SOURCE'}}],
  }));
  const snapshot={customers,currency:'USD',invoiceNo:id(),invoiceBatchId:id(),invoiceTotal:'120.00'};
  const input={schemaVersion:3,snapshot};
  const denied=structuredClone(input);
  denied.snapshot.customers[0].muledgerCustomerId=origin.id;
  await expect(previewPrepayments(denied,3)).rejects.toMatchObject({status:403});
  const foreign = await db.order.create({data:{orderNo:orderNo+'-other',invoiceId:pool.id,amount:0,customerId:first.id,createdBy:a.id}});
  const mixed = structuredClone(input);
  const firstGroup = mixed.snapshot.customers[0];
  const extra = {sourceOrderNo:foreign.orderNo,displayOrderNo:foreign.orderNo,goodsAmount:'10.00',portionId:id(),
    binding:{type:'LEDGER_ORDER',id:foreign.id}};
  firstGroup.orderRefs[0].goodsAmount='40.00';
  await expect(previewPrepayments({...mixed,snapshot:{...mixed.snapshot,customers:[
    {...firstGroup,orderRefs:[...firstGroup.orderRefs,extra]},mixed.snapshot.customers[1]]}},3)).rejects.toMatchObject({status:403});
  const scope={owners:[b.id],customers:[b.id]};
  const staffPreview=(payload:unknown)=>db.$transaction(tx=>previewInTransaction(tx,payload,3,scope));
  const single={schemaVersion:3,snapshot:{...snapshot,invoiceTotal:'60.00',customers:[customers[0]]}};
  expect((await staffPreview(single)).groups).toEqual((await previewPrepayments(single,3)).groups);
  await expect(staffPreview(input)).rejects.toBeInstanceOf(StaffDenied);
  const quote=await previewPrepayments(input,3);
  expect(quote.groups.map(g=>g.availableAmount)).toEqual(['0.00','0.00']);
  const reserve={...input,requestId:id(),expectedRevision:quote.revision,previousPlan:null,mode:'RECALCULATE'};
  const plan=await reservePrepayments(reserve,3);
  await expect(readPrepaymentPlan({planId:plan.plan.planId})).rejects.toMatchObject({status:409});
  const generation={...input,source:'MUCONT',generationId:id(),documentVersion:1,publicationSequence:1,
    generatedAt:new Date().toISOString(),plan:plan.plan,customerSnapshots:customers.map((g,i)=>({billingGroupId:g.billingGroupId,
      customerSnapshot:{name:'Test',mark:[first,second][i].mark,phone:'untrusted',city:'untrusted'}}))};
  const send=()=>acceptPrepaymentGeneration(generation,undefined,undefined,3);
  expect((await send()).result).toBe('APPLIED');
  expect((await send()).result).toBe('DUPLICATE');
  expect(await db.order.count({where:{orderNo,customerPhone:'untrusted'}})).toBe(0);
  const key={invoiceBatchId:snapshot.invoiceBatchId,billingGroupId:customers[0].billingGroupId,generationId:generation.generationId,publicationSequence:1};
  expect(await readGroupFinance(a,key)).toEqual({status:'forbidden'});
  expect(await readGroupFinance(b,key)).toMatchObject({status:'available',prepaymentCents:0,outstandingCents:6000});
  for(const owner of [b,c]){
    const records=await listOrderTrackers(owner,{search:orderNo});
    expect(records.data).toHaveLength(1);
    expect(records.data[0]).toMatchObject({financeOrderNo:orderNo,amount:60,orderBalance:60,depositAmount:0});
    expect(await findOrderIdByNoOrAlias(orderNo,buildOrderVisibilityWhere([owner.id]))).not.toBeNull();
  }
  await expect(findOrderIdByNoOrAlias(orderNo,buildOrderVisibilityWhere([a.id,b.id,c.id]))).rejects.toMatchObject({status:409});
  expect((await db.order.findUniqueOrThrow({where:{id:original.id}})).orderBalance.toNumber()).toBe(-90);
  expect(await db.receiptFunding.count({where:{receiptId:paid.id}})).toBe(0);
});

test('same customer preserves ordinary access but never opens V3 or a mixed remittance', async()=>{
  const account=()=>db.user.create({data:{email:randomUUID()+'@example.test',role:'SALES',level:3,password:'fixture'}});
  const a=await account(), b=await account();
  const customer=await db.customer.create({data:{ownerId:a.id,createdBy:a.id,mark:randomUUID(),normalizedMark:randomUUID(),
    orderName:randomUUID(),name:'Fixture',phone:'',city:''}});
  const fixture=async(shared:boolean)=>{
    const invoice=await db.invoice.create({data:{invNo:randomUUID(),createdBy:b.id}});
    const order=await db.order.create({data:{invoiceId:invoice.id,customerId:customer.id,orderNo:randomUUID(),
      billingKey:shared?randomUUID():'',createdBy:b.id,managedById:b.id,amount:25}});
    const receipt=await db.receipt.create({data:{customerId:customer.id,orderId:order.id,orderNo:order.orderNo,usd:25,createdBy:b.id}});
    return {invoice,order,receipt,item:{orderNo:order.orderNo,receiptId:receipt.id,amount:25}};
  };
  const ordinary=await fixture(false), shared=await fixture(true);
  for (const [data,expected] of [[ordinary,1],[shared,0]] as const) {
    expect(await db.invoice.count({where:{id:data.invoice.id,...buildInvoiceVisibilityWhere([a.id])}})).toBe(expected);
    expect(await db.order.count({where:{id:data.order.id,...buildOrderVisibilityWhere([a.id])}})).toBe(expected);
    expect(await db.receipt.count({where:{id:data.receipt.id,...buildReceiptVisibilityWhere([a.id])}})).toBe(expected);
  }
  const detail=await db.detail.create({data:{totalAmount:50,createdBy:b.id,items:{create:[ordinary.item,shared.item]}}});
  const swift=await db.swift.create({data:{detailId:detail.id,amount:50,createdBy:b.id}});
  for(const [id,expected] of [[a.id,0],[b.id,1]] as const){
    expect(await db.detail.count({where:{id:detail.id,...buildDetailVisibilityWhere([id])}})).toBe(expected);
    expect(await db.swift.count({where:{id:swift.id,...buildSwiftVisibilityWhere([id])}})).toBe(expected);
  }
});
