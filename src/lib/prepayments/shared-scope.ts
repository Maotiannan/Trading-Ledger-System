import type { DbTransactionClient } from '@/lib/transaction';
import { resolveSources } from './sources';
import { allowsRead, staffSelect, staffSnapshot } from '@/lib/staff/policy';
import { conflict, PrepaymentError, type FinancialSnapshot } from './contract';
import { sharedFinancialHash, type SharedSnapshot } from './shared-contract';

// Only ordinary bindings enter the legacy resolver. Shared lines never become
// lookup candidates, even if both parties happen to use the same customer.
export function ordinarySources(snapshot: SharedSnapshot): FinancialSnapshot {
  return { ...snapshot, customers: snapshot.customers.map(group => ({
    ...group, orderRefs: group.orderRefs.flatMap(ref => 'sharedSource' in ref ? [] : [ref]),
  })) };
}

export async function requireSharedScope(tx: DbTransactionClient, snapshot: SharedSnapshot) {
  sharedFinancialHash(snapshot);
  const users = await tx.user.findMany({ select: staffSelect });
  const customers = await tx.customer.findMany({
    where: { id: { in: snapshot.customers.map(group => group.muledgerCustomerId) } },
    select: { id: true, ownerId: true },
  });
  const existing = await tx.mucontInvoiceGroup.findMany({
    where: { invoiceBatchId: snapshot.invoiceBatchId },
    select: { billingGroupId: true, customerId: true, order: { select: { managedById: true, billingKey: true } } },
  });
  for (const group of snapshot.customers) {
    const actor = staffSnapshot(users, group.receivableOwnerUserId);
    const customer = customers.find(c => c.id === group.muledgerCustomerId);
    if (!actor || !customer || !allowsRead(actor, 'customer', customer.ownerId)
      || !actor.features.includes('invoice.write')) {
      throw new PrepaymentError(403, 'CUSTOMER_SCOPE_FORBIDDEN', 'Receivable owner or customer unavailable.');
    }
    const linked = existing.find(row => row.billingGroupId === group.billingGroupId);
    if (linked && (!linked.order.billingKey || linked.customerId !== customer.id ||
      linked.order.managedById !== actor.userId)) conflict('Existing group identity changed.');
    for (const ref of group.orderRefs) {
      if ('sharedSource' in ref) {
        if (ref.sharedSource.sourceOwnerUserId === actor.userId || !users.some(u=>u.id===ref.sharedSource.sourceOwnerUserId))
          conflict('Invalid allocation owner.');
      } else if (!ref.binding) conflict('Mixed invoices require an explicit ordinary source.');
    }
  }
  // An ordinary line on a mixed invoice cannot borrow the shared line's
  // exception. Customer visibility is not authority over someone else's funds.
  const ordinary = ordinarySources(snapshot);
  if (ordinary.customers.some(group => group.orderRefs.length)) {
    const { sources } = await resolveSources(tx, ordinary);
    for (const group of snapshot.customers) {
      const rows = sources.get(group.billingGroupId) ?? [];
      if (!rows.length) continue;
      const ids = (key: 'orderId' | 'orderTrackerId') => [...new Set(rows.flatMap(row => row[key] ? [row[key]] : []))];
      const orders = ids('orderId'), trackers = ids('orderTrackerId');
      const owner = group.receivableOwnerUserId;
      const OR = [{ managedById: owner }, { managedById: null, createdBy: owner }];
      if (rows.some(row => !row.orderId && !row.orderTrackerId) ||
          (orders.length && await tx.order.count({where:{id:{in:orders},billingKey:'',OR}}) !== orders.length) ||
          (trackers.length && await tx.orderTracker.count({where:{id:{in:trackers},OR}}) !== trackers.length)) {
        throw new PrepaymentError(403, 'SOURCE_SCOPE_FORBIDDEN', 'Ordinary funding source unavailable.');
      }
    }
  }
  if (existing.some(row => !row.order.billingKey)) conflict('Cannot reinterpret an ordinary invoice as shared.');
}
