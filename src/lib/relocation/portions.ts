import { Prisma } from '@prisma/client';
import { addMoney, subtractMoney, toDecimal, type MoneyInput } from '@/lib/money';
import { customerBusinessSelect } from '@/lib/customer-business-label';

export const activeMoves = {
  where: { revokedAt: null },
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  select: {
    id: true,
    pendingMode: true,
    requestId: true,
    customerId: true,
    amount: true,
    createdAt: true,
    customer: {
      select: {
        ...customerBusinessSelect,
        id: true,
        ownerId: true,
        name: true,
        companyName: true,
        phone: true,
        city: true,
      },
    },
    payments: {
      orderBy: { id: 'asc' },
      where: { closedAt: null, kind: { not: 'EXCESS' } },
      select: { amount: true, receiptId: true, kind: true, allocationId: true },
    },
  },
} satisfies Prisma.Order$relocationsArgs;

export type Move = Prisma.OrderRelocationGetPayload<{ select: typeof activeMoves.select }>;
type Share = { customerId: string; amount: Prisma.Decimal; paid: Prisma.Decimal; due: Prisma.Decimal };

// Total paid already excludes unapplied funds. Each applied cent belongs to one share only.
export function portions(
  order: { customerId?: string | null; amount: MoneyInput; relocations?: Move[] },
  balance: MoneyInput,
) {
  const rows = new Map<string, Share>();
  const add = (key: string, amount: MoneyInput, paid: MoneyInput) => {
    const prior = rows.get(key);
    const total = addMoney([amount, prior?.amount]);
    const settled = addMoney([paid, prior?.paid]);
    rows.set(key, { customerId: key, amount: total, paid: settled, due: total.minus(settled) });
  };
  const moves = order.relocations || [];
  const transferred = addMoney(moves.map((m) => m.amount));
  const paid = addMoney(moves.flatMap((m) => m.payments.map((p) => p.amount)));
  add(
    order.customerId || '',
    subtractMoney(order.amount, transferred),
    subtractMoney(order.amount, balance).minus(paid),
  );
  for (const m of moves) add(m.customerId, m.amount, addMoney(m.payments.map((p) => p.amount)));
  return [...rows.values()];
}

export const buyerWhere = (ids: string[]) => ({
  OR: [{ customerId: { in: ids } }, { relocations: { some: { customerId: { in: ids }, revokedAt: null } } }],
});

export function attributedOrders<
  T extends {
    customerId?: string | null;
    amount: MoneyInput;
    relocations?: Move[];
    customer?: { mark?: string | null } | null;
  },
>(row: T, balance: MoneyInput, includeOrigin = false) {
  if (!row.relocations?.length) return [{ ...row, outstanding: Number(balance), pendingDue: 0, pending: false }];
  return portions(row, balance)
    .filter((s) => s.amount.gt(0) || (includeOrigin && s.customerId === row.customerId))
    .map((s) => {
      const customer = row.relocations?.find((m) => m.customerId === s.customerId)?.customer || row.customer;
      const pending = row.relocations!.filter((m) => m.customerId === s.customerId && m.pendingMode);
      const pendingDue = addMoney(
        pending.map((m) => toDecimal(m.amount).minus(addMoney(m.payments.map((p) => p.amount)))),
      );
      return {
        ...row,
        customerId: s.customerId,
        customer,
        amount: s.amount,
        outstanding: s.due.toNumber(),
        pending: pending.length > 0,
        pendingDue: pendingDue.toNumber(),
      };
    });
}

export function distribute(moves: Move[], customerId: string, amount: MoneyInput) {
  let remainder = toDecimal(amount);
  const rows = [];
  for (const move of moves) {
    if (move.customerId !== customerId || remainder.lte(0)) continue;
    const due = move.amount.minus(addMoney(move.payments.map((p) => p.amount)));
    if (due.lte(0)) continue;
    const used = Prisma.Decimal.min(due, remainder);
    rows.push({ relocationId: move.id, amount: used });
    remainder = remainder.minus(used);
  }
  return { rows, remainder };
}
