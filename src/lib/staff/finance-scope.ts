import { StaffDenied } from './session';
import { managedOwnershipWhere } from '@/lib/resource-visibility';
import type { DbTransactionClient } from '@/lib/transaction';
import { allowsRead, type StaffSnapshot } from './policy';
import type { FinancialSnapshot } from '@/lib/prepayments/contract';
import type { SharedSnapshot } from '@/lib/prepayments/shared-contract';
import type { Candidate, ResolvedSource } from '@/lib/prepayments/sources';


const scopeDenied = () => new StaffDenied();

export function financeScope(snapshot: StaffSnapshot) {
  if (!snapshot.ledgerAccess || !snapshot.contAccess || !['finance.read','customer.read','invoice.read']
    .every(key => snapshot.features.includes(key))) throw scopeDenied();
  const owners = snapshot.ownerVisibleIds.filter(id => allowsRead(snapshot,'finance',id) && allowsRead(snapshot,'invoice',id));
  if (!owners.length) throw scopeDenied();
  return {owners, customers:snapshot.ownerVisibleIds.filter(id => allowsRead(snapshot,'customer',id))};
}
export type FinanceScope = ReturnType<typeof financeScope>;

export function staffOrders(scope: FinanceScope) {
  return { ...managedOwnershipWhere(scope.owners), customer:{ownerId:{in:scope.customers}} };
}

type Snapshot = FinancialSnapshot | SharedSnapshot;
export async function requirePreviewGroups(tx: DbTransactionClient, scope: FinanceScope, input: Snapshot) {
  const {invoiceBatchId} = input;
  const linked = await tx.mucontInvoiceGroup.findMany({where:{invoiceBatchId},select:{customerId:true,orderId:true}});
  const prior = await tx.prepaymentPlan.findFirst({where:{invoiceBatchId,state:{in:['RESERVED','APPLIED']}},
    orderBy:{version:'desc'}, select:{snapshot:true}});
  const groups = [...input.customers, ...((prior?.snapshot as Snapshot | undefined)?.customers ?? [])];
  if (groups.some(g=>'receivableOwnerUserId' in g && !scope.owners.includes(g.receivableOwnerUserId))) throw scopeDenied();
  const customers = [...new Set([...groups.map(g=>g.muledgerCustomerId),...linked.map(g=>g.customerId)])];
  if (!customers.length || await tx.customer.count({where:{id:{in:customers},ownerId:{in:scope.customers}}}) !== customers.length)
    throw scopeDenied();
  if (linked.length && await tx.order.count({where:{id:{in:linked.map(g=>g.orderId)},...staffOrders(scope)}}) !== linked.length)
    throw scopeDenied();
}

type Detail = {sources:ResolvedSource[]; candidates:Candidate[]; linkedOrderId:string|null};
export async function requirePreviewSources(tx: DbTransactionClient, scope: FinanceScope, details: Map<string, Detail>) {
  const rows = [...details.values()];
  const sources = rows.flatMap(row=>row.sources);
  const orders = [...new Set(sources.flatMap(s=>s.orderId ? [s.orderId] : []))];
  const trackers = [...new Set(sources.flatMap(s=>s.orderTrackerId ? [s.orderTrackerId] : []))];
  const linked = rows.flatMap(row=>row.linkedOrderId ? [row.linkedOrderId] : []);
  const receipts = new Set(rows.flatMap(row=>row.candidates.map(c=>c.receiptId)));
  if (orders.length && await tx.order.count({where:{id:{in:orders},...staffOrders(scope)}}) !== orders.length) throw scopeDenied();
  if (trackers.length && await tx.orderTracker.count({where:{id:{in:trackers},...managedOwnershipWhere(scope.owners)}}) !== trackers.length)
    throw scopeDenied();
  // Direct and allocated payments affect paidAmount even when absent from the candidate list.
  if (linked.length) {
    const paid = await tx.order.findMany({where:{id:{in:linked}},select:{
      receipts:{where:{funding:null,status:{not:'SIGNING_PENDING'}},select:{id:true}},
      paymentAllocations:{where:{state:'APPLIED',funding:{active:true}},select:{funding:{select:{originalReceiptId:true}}}},
    }});
    for (const order of paid) {
      order.receipts.forEach(r=>receipts.add(r.id));
      order.paymentAllocations.forEach(a=>receipts.add(a.funding.originalReceiptId));
    }
  }
  if (receipts.size && await tx.receipt.count({where:{id:{in:[...receipts]},...managedOwnershipWhere(scope.owners),
    order:staffOrders(scope), AND:[{OR:[{customerId:null},{customer:{ownerId:{in:scope.customers}}}]}]}}) !== receipts.size)
    throw scopeDenied();
}
