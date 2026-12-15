import { findCustomerOrderNameMatchesWithExecutor, type CustomerOrderNameReadExecutor } from '@/lib/customer-order-name-service';

export async function matchStaffOrder(tx: CustomerOrderNameReadExecutor, owners: string[], orderNo: string) {
  const rows = owners.length ? await findCustomerOrderNameMatchesWithExecutor(tx, owners, orderNo) : [];
  if (rows.length !== 1) return { match: rows.length ? 'AMBIGUOUS' : 'NONE', customers: [], nextCursor: null };
  const {id, mark, name} = rows[0].customer;
  return { match: 'UNIQUE', customers: [{id, mark, name}], nextCursor: null };
}
