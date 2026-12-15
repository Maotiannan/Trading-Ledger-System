import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { canonicalHash, conflict, financialGroupSchema, financialSnapshotSchema, generationRequestSchema,
  previewRequestSchema, reserveRequestSchema, releaseRequestSchema, identity, money, orderNumber, sourceBindingSchema, utf8Compare } from './contract';

const line = z.strictObject({ sourceOrderNo: orderNumber, displayOrderNo: orderNumber, goodsAmount: money, portionId: identity });
const sharedLine = line.extend({
  binding: z.strictObject({type:z.literal('MUCONT_SHARED_ALLOCATION'),id:identity}),
  sharedSource:z.strictObject({worklistRowId:identity,sourceOwnerUserId:identity,prepaymentPolicy:z.literal('EXCLUDE_SOURCE')}),
});
const regularLine = line.extend({binding:sourceBindingSchema.nullable()});
const group = financialGroupSchema.extend({receivableOwnerUserId:identity,orderRefs:z.array(z.union([sharedLine,regularLine])).min(1).max(200)});
export const sharedSnapshotSchema = financialSnapshotSchema.extend({customers:z.array(group).max(200)});
export const sharedGenerationSchema = generationRequestSchema.extend({schemaVersion:z.literal(3),snapshot:sharedSnapshotSchema});
export const sharedPreviewSchema = previewRequestSchema.extend({schemaVersion:z.literal(3),snapshot:sharedSnapshotSchema});
export const sharedReserveSchema = reserveRequestSchema.extend({schemaVersion:z.literal(3),snapshot:sharedSnapshotSchema});
export const sharedReleaseSchema = releaseRequestSchema.extend({schemaVersion:z.literal(3)});
export type SharedSnapshot = z.infer<typeof sharedSnapshotSchema>;

export function sharedFinancialHash(value:SharedSnapshot) {
  const seen = new Set<string>(), groups = new Set<string>(), portions = new Set<string>();
  let total = new Prisma.Decimal(0);
  const customers = [...value.customers].sort((a,b)=>utf8Compare(a.billingGroupId,b.billingGroupId)).map(({orderRefs,...fields})=>{
    if (groups.has(fields.billingGroupId) || value.groupChanges?.removedBillingGroupIds.includes(fields.billingGroupId)) conflict('Invalid billing group.');
    groups.add(fields.billingGroupId);
    let goods = new Prisma.Decimal(0);
    const sources=orderRefs.map(ref=>{
      const binding=ref.binding ?? {type:'UNBOUND',id:ref.sourceOrderNo};
      const key=JSON.stringify([binding.type,binding.id]);
      if (seen.has(key) || portions.has(ref.portionId)) conflict('Duplicate source or portion.');
      seen.add(key);
      portions.add(ref.portionId);
      goods=goods.plus(ref.goodsAmount);
      return {...binding,goodsAmount:ref.goodsAmount,portionId:ref.portionId,
        ...('sharedSource' in ref ? {sharedSource:ref.sharedSource} : {})};
    }).sort((a,b)=>utf8Compare([a.type,a.id,a.portionId].join(':'),[b.type,b.id,b.portionId].join(':')));
    if (!goods.eq(fields.goodsAmount) || !goods.plus(fields.adjustmentAmount).plus(fields.freightAmount).eq(fields.totalAmount)) conflict('Group amounts do not reconcile.');
    total=total.plus(fields.totalAmount);
    return {...fields,sources};
  });
  if (!total.eq(value.invoiceTotal) || Boolean(value.groupChanges?.cancelInvoice)!==(customers.length===0)) conflict('Invoice amount or cancellation mismatch.');
  return canonicalHash({invoiceBatchId:value.invoiceBatchId,currency:value.currency,invoiceTotal:value.invoiceTotal,customers,
    ...(value.groupChanges ? {groupChanges:{...value.groupChanges,removedBillingGroupIds:[...value.groupChanges.removedBillingGroupIds].sort(utf8Compare)}}:{})});
}
