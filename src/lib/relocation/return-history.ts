import { db } from '../db';
import { buildOrderVisibilityWhere } from '../resource-visibility';
import { returnedCreditPrefix } from '../prepayments/sources';

export type ReturnHistory = { amount: string; transferred: string; orders: string[] };

// A return event and its credit share the same id. Only expose destinations visible now.
export async function returnHistory(ids: string[], ownerIds: string[]) {
  const events = ids.filter((id) => id.startsWith(returnedCreditPrefix));
  const result = new Map<string, ReturnHistory>();
  if (!events.length) return result;
  const entries = await db.orderPaymentAttribution.findMany({
    where: { id: { in: events }, kind: 'POOL_RETURN', closedAt: { not: null } },
    select: { id: true, amount: true, customerId: true },
  });
  const byId = new Map(entries.map((row) => [row.id, row]));
  const owners = await db.customer.findMany({
    where: { ownerId: { in: ownerIds }, id: { in: entries.map((row) => row.customerId) } },
    select: { id: true },
  });
  const credits = await db.prepaymentCredit.findMany({
    where: { id: { in: events }, customerId: { in: owners.map((c) => c.id) } },
    select: {
      id: true,
      customerId: true,
      amount: true,
      transfersOut: {
        where: { reversedAt: null },
        select: {
          toCredit: {
            select: {
              allocations: {
                where: { state: 'APPLIED', order: buildOrderVisibilityWhere(ownerIds) },
                select: { order: { select: { orderNo: true } } },
              },
            },
          },
        },
      },
    },
  });
  for (const credit of credits) {
    const entry = byId.get(credit.id);
    if (!entry || entry.customerId !== credit.customerId) continue;
    result.set(credit.id, {
      amount: entry.amount.toFixed(2),
      transferred: entry.amount.minus(credit.amount).toFixed(2),
      orders: [
        ...new Set(
          credit.transfersOut.flatMap((t) =>
            t.toCredit.allocations.flatMap((a) => (a.order ? [a.order.orderNo] : [])),
          ),
        ),
      ],
    });
  }
  return result;
}
