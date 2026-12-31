import type { DbTransactionClient as Tx } from '@/lib/transaction';
import type { CurrentUser } from '@/lib/request-auth';
import { customerAccessWhere } from '@/lib/customer-scope';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { buildOrderVisibilityWhere } from '@/lib/resource-visibility';
import { getCustomerPayerBase } from '@/lib/customer-display';
import { activeSettlements } from '@/lib/settlement/balance';
import { receiptBalanceSelect, paymentAllocationsSelect } from '@/lib/prepayments/balance-select';
import { computeOrderBalanceFromReceipts } from '@/lib/order-balance';
import { activeMoves, portions } from './portions';
import { conflict, denied, ledgerUser, lockParticipants, profile } from './book';

async function buyerRows(tx: Tx, user: CurrentUser, orderId: string | null) {
  if (
    !orderId ||
    !tx.orderRelocation ||
    !(await tx.orderRelocation.findFirst({ where: { orderId }, select: { id: true } }))
  )
    return [];
  const owners = Array.from((await getHierarchyScope(user, tx)).ownerVisibleIds);
  const order = await tx.order.findFirst({
    where: { id: orderId, ...buildOrderVisibilityWhere(owners), invoice: { canceledAt: null } },
    select: {
      amount: true,
      customerId: true,
      relocations: activeMoves,
      receipts: { select: receiptBalanceSelect },
      settlements: activeSettlements, paymentAllocations: paymentAllocationsSelect,
    },
  });
  if (!order) denied();
  const shares = portions(order, computeOrderBalanceFromReceipts(order)).filter((s) => s.amount.gt(0));
  const visible = await tx.customer.findMany({
    where: { ...(await customerAccessWhere(user, tx)), id: { in: shares.map((s) => s.customerId) } },
    select: profile,
  });
  if (visible.length !== shares.length) denied();
  const owing = shares.filter((s) => s.due.gt(0));
  const full = order.relocations.some((m) => m.pendingMode === 'FULL');
  return (owing.length ? owing : shares.filter((s) => !full || s.customerId !== order.customerId)).map((s) => {
    const { ownerId: _owner, ...c } = visible.find((c) => c.id === s.customerId)!;
    return {
      ...c,
      displayName: getCustomerPayerBase(c) || c.mark,
      pending: order.relocations.some((m) => m.customerId === s.customerId && !!m.pendingMode),
      balance: s.due.toFixed(2),
      rawBalance: s.amount.minus(s.paid).toFixed(2),
    };
  });
}
export async function buyerChoices(tx: Tx, user: CurrentUser, orderId: string | null) {
  return (await buyerRows(tx, user, orderId)).map(({ rawBalance: _raw, ...buyer }) => buyer);
}
export type Buyer = Awaited<ReturnType<typeof buyerChoices>>[number];
export function pickBuyer(choices: Buyer[], id?: string | null, mark?: string | null) {
  if (!choices.length) return null;
  const matches = mark ? choices.filter((b) => b.mark === mark) : choices;
  const c = id ? choices.find((b) => b.id === id) : matches.length === 1 ? matches[0] : null;
  if (!c) conflict('请选择此订单的付款客户 / Select the paying customer for this order');
  return c;
}
// Only a buyer verified under the financial mutex may depart from the original binding.
const authorized = new WeakMap<Tx, { orderId: string; customerId: string; balance: string }>();
export function verifiedBuyer(tx: Tx, orderId?: string | null) {
  const entry = authorized.get(tx);
  return entry && entry.orderId === orderId ? entry : null;
}
export async function bindBuyer(
  tx: Tx,
  user: CurrentUser,
  orderId: string | null,
  id?: string | null,
  mark?: string | null,
) {
  authorized.delete(tx);
  if (!orderId || !tx.orderRelocation) return null;
  await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${orderId} FOR UPDATE`;
  if (!(await tx.orderRelocation.findFirst({ where: { orderId }, select: { id: true } }))) return null;
  await lockParticipants(tx, orderId, [user.id]);
  const current = await ledgerUser(tx, user.id);
  if (user.sessionVersion !== undefined && current.sessionVersion !== user.sessionVersion) denied();
  const rows = await buyerRows(tx, current, orderId);
  const c = pickBuyer(rows, id, mark);
  if (!c) conflict();
  // A top-up replaces a previous adjustment. A waived shortfall is not cash.
  const raw = rows.find(row => row.id === c.id)!.rawBalance;
  authorized.set(tx, { orderId, customerId: c.id, balance: raw });
  return {
    customerId: c.id,
    customerCompanyName: c.companyName,
    customerMark: c.mark,
    customerName: c.name,
    customerPhone: c.phone,
    customerCity: c.city,
    customerPayerName: getCustomerPayerBase(c),
    needsCustomerFix: false,
    balance: c.balance,
  };
}

export async function protectedOrders(tx: Tx, ids: string[]) {
  if (!ids.length || !tx.orderRelocation) return false;
  const orderId = { in: ids };
  return !!(
    (await tx.orderRelocation.findFirst({ where: { orderId, revokedAt: null }, select: { id: true } })) ||
    (await tx.orderPaymentAttribution.findFirst({ where: { orderId, closedAt: null }, select: { id: true } }))
  );
}
export const protectedConflict = () =>
  conflict('请先处理订单转移、归属款及退回款 / Resolve order relocations and attributed payments first');
// A repricing grant is scoped to this one financial transaction and exact amount-only update.
const repricing = new WeakMap<Tx, { id: string; amount: string }>();
export async function writePendingPrice(tx: Tx, id: string, amount: string) {
  repricing.set(tx, { id, amount });
  try {
    return await tx.order.update({ where: { id }, data: { amount } });
  } finally {
    repricing.delete(tx);
  }
}
export async function guardRelocation(
  tx: Tx,
  model: 'order' | 'receipt',
  method: string,
  ids: string[],
  data: Record<string, unknown>[],
  targets: string[] = [],
) {
  if (!tx.orderRelocation) return;
  const removing = method.startsWith('delete');
  if (model === 'order') {
    const price = repricing.get(tx);
    if (
      price &&
      method === 'update' &&
      ids.length === 1 &&
      ids[0] === price.id &&
      data.length === 1 &&
      Object.keys(data[0]).length === 1 &&
      data[0].amount === price.amount
    )
      return;
    if (
      (removing ||
        data.some((d) =>
          [
            'customerId',
            'customer',
            'amount',
            'orderNo',
            'invoice',
            'invoiceId',
            'canceledAt',
            'paymentAllocationMode',
          ].some((k) => k in d),
        )) &&
      (await protectedOrders(tx, ids))
    )
      protectedConflict();
    return;
  }
  if (
    !removing &&
    !method.startsWith('create') &&
    !data.some(
      (d) =>
        ['customerId', 'customer', 'order', 'orderId', 'usd', 'mergedToId', 'isMerged', 'orderNo'].some(
          (k) => k in d,
        ) || ['SIGNING_PENDING', 'TRANSFERRED'].includes(String(d.status)),
    )
  )
    return;
  const existing = ids.length
    ? await tx.receipt.findMany({ where: { id: { in: ids } }, select: { orderId: true, status: true } })
    : [];
  const affected = [...new Set([...targets, ...existing.flatMap((r) => (r.orderId ? [r.orderId] : []))])];
  if (!(await protectedOrders(tx, affected))) return;
  if (existing.length && existing.some((r) => r.status !== 'SIGNING_PENDING')) protectedConflict();
  if (removing) return;
  if (affected.length !== 1 || data.length !== 1 || method === 'createMany') protectedConflict();
  const orderId = affected[0];
  const buyer = verifiedBuyer(tx, orderId);
  if (!buyer || data[0].customerId !== buyer.customerId) protectedConflict();
}
