import { Prisma } from '@prisma/client';
import { addMoney } from '../money';
import { effectiveReceiptAmount, isReceiptIncludedInOrderBalance } from '../order-balance';
import { receiptTransferAmountSelect } from '../prepayments/balance-select';
import { DEPOSIT_POOL_INVOICE_NO, UN_ASSOCIATED_POOL_INVOICE_NO } from '../payment-type-classifier';

const receiptFacts = {
  id: true,
  customerId: true,
  status: true,
  createdAt: true,
  usd: true,
  needsCustomerFix: true,
  ...receiptTransferAmountSelect,
} as const;

// Do not load the receipt image, payer or free text for a financial comparison.
export const orderFacts = {
  id: true,
  customerId: true,
  amount: true,
  needsCustomerFix: true,
  canceledAt: true,
  invoice: { select: { invNo: true, canceledAt: true } },
  mucontGroup: { select: { invoiceBatchId: true } },
  relocations: {
    where: { revokedAt: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, customerId: true, amount: true, pendingMode: true },
  },
  attributedPayments: {
    where: { closedAt: null },
    select: {
      id: true,
      customerId: true,
      amount: true,
      receiptId: true,
      allocationId: true,
      relocationId: true,
      kind: true,
    },
  },
  receipts: { select: { ...receiptFacts, funding: { select: { id: true } } } },
  paymentAllocations: {
    where: { state: { in: ['APPLIED', 'RESERVED'] } },
    select: {
      id: true,
      amount: true,
      appliedAt: true,
      state: true,
      creditId: true,
      credit: { select: { customerId: true } },
      funding: { select: { active: true, originalReceiptId: true, receipt: { select: receiptFacts } } },
    },
  },
} satisfies Prisma.OrderSelect;
export type Facts = Prisma.OrderGetPayload<{ select: typeof orderFacts }>;
type Cash = { receiptId: string; time: number; amount: Prisma.Decimal };
type Responsibility = { amount: Prisma.Decimal; events: Map<string, Cash> };
type Share = Responsibility & { parts: Map<string, Responsibility> };
export type Claim = {
  kind: 'ORDER' | 'CREDIT' | 'LEGACY' | 'EXCESS';
  subjectId: string;
  customerId: string;
  orderId: string | null;
  creditId: string | null;
  receiptId: string;
  amount: Prisma.Decimal;
  basis: Prisma.InputJsonObject;
};
export function chronological(events: Map<string, Cash>) {
  return [...events.values()].sort((a, b) => a.time - b.time || a.receiptId.localeCompare(b.receiptId));
}

// One actual receipt can contribute to several portions. Only its applied
// contribution belongs to each buyer; an excess is not a second cash event.
export function paymentShares(order: Facts) {
  const origin = order.customerId;
  if (
    !origin ||
    order.canceledAt ||
    order.invoice.canceledAt ||
    order.needsCustomerFix ||
    order.invoice.invNo === UN_ASSOCIATED_POOL_INVOICE_NO
  )
    return null;
  const shares = new Map<string, Share>();
  const original = order.amount.minus(addMoney(order.relocations.map((m) => m.amount)));
  if (original.lt(0)) return null;
  function addPart(customerId: string, id: string, amount: Prisma.Decimal) {
    const share = shares.get(customerId) ?? {
      amount: new Prisma.Decimal(0),
      events: new Map(),
      parts: new Map(),
    };
    share.amount = share.amount.plus(amount);
    share.parts.set(id, { amount, events: new Map() });
    shares.set(customerId, share);
  }
  addPart(origin, order.id, original);
  for (const m of order.relocations) addPart(m.customerId, m.id, m.amount);

  function post(id: string, receiptId: string, time: Date, amount: Prisma.Decimal, partId = order.id) {
    const share = shares.get(id);
    const part = share?.parts.get(partId);
    if (!share || !part || amount.lt(0)) return false;
    if (amount.isZero()) return true;
    for (const events of [share.events, part.events]) {
      const prior = events.get(receiptId);
      events.set(receiptId, {
        receiptId,
        time: Math.max(prior?.time ?? 0, time.getTime()),
        amount: amount.plus(prior?.amount ?? 0),
      });
    }
    return true;
  }
  for (const r of order.receipts) {
    if (
      r.funding ||
      !isReceiptIncludedInOrderBalance(r.status) ||
      r.generatedByBalanceTransfer?.state === 'VOIDED'
    )
      continue;
    let remaining = effectiveReceiptAmount(r);
    if (r.needsCustomerFix || remaining.lt(0)) return null;
    let verified = new Prisma.Decimal(0);
    for (const p of order.attributedPayments.filter((p) => p.receiptId === r.id)) {
      if (p.kind === 'ORIGINAL') {
        verified = verified.plus(p.amount);
        continue;
      }
      remaining = remaining.minus(p.amount);
      if (
        p.relocationId &&
        p.kind !== 'EXCESS' &&
        !post(p.customerId, r.id, r.createdAt, p.amount, p.relocationId)
      )
        return null;
    }
    if (remaining.gt(0) && r.customerId !== origin && !verified.eq(remaining)) return null;
    if (!post(origin, r.id, r.createdAt, remaining)) return null;
  }
  // A PAID/ALL move is tied to the original receipt, not an allocation id.
  // Its basis is only the part actually applied to this order, never the face
  // value of the ticket or money applied to a different invoice.
  const inherited = order.attributedPayments.filter((p) => p.kind === 'INHERITED' && !p.allocationId);
  const movedFunding = new Map<string, { amount: Prisma.Decimal; date: Date }>();
  for (const a of order.paymentAllocations) {
    if (a.state !== 'APPLIED') continue;
    const r = a.funding.receipt;
    if (
      !a.funding.active ||
      !r ||
      r.needsCustomerFix ||
      r.id !== a.funding.originalReceiptId ||
      !isReceiptIncludedInOrderBalance(r.status)
    )
      return null;
    let remaining = a.amount;
    for (const p of order.attributedPayments.filter(
      (p) => p.allocationId === a.id && p.relocationId && p.kind !== 'EXCESS',
    )) {
      if (!p.relocationId || !post(p.customerId, r.id, a.appliedAt ?? r.createdAt, p.amount, p.relocationId))
        return null;
      remaining = remaining.minus(p.amount);
    }
    if (
      remaining.gt(0) &&
      a.credit.customerId !== origin &&
      !order.attributedPayments.some(
        (p) => p.allocationId === a.id && p.kind === 'ORIGINAL' && p.amount.eq(remaining),
      )
    )
      return null;
    const date = a.appliedAt ?? r.createdAt;
    if (remaining.lt(0)) return null;
    if (inherited.some((p) => p.receiptId === r.id)) {
      const prior = movedFunding.get(r.id);
      movedFunding.set(r.id, {
        amount: remaining.plus(prior?.amount ?? 0),
        date: prior && prior.date > date ? prior.date : date,
      });
    } else if (!post(origin, r.id, date, remaining)) return null;
  }
  for (const [id, applied] of movedFunding) {
    const transfers = inherited.filter((p) => p.receiptId === id);
    if (!applied.amount.eq(addMoney(transfers.map((p) => p.amount)))) return null;
    for (const p of transfers) {
      if (!p.relocationId || !post(p.customerId, id, applied.date, p.amount, p.relocationId)) return null;
    }
  }
  return shares;
}

export function orderClaims(order: Facts, shares: Map<string, Share>): Claim[] {
  const legacy = order.invoice.invNo === DEPOSIT_POOL_INVOICE_NO;
  const claims: Claim[] = [];
  for (const [customerId, share] of shares) {
    const payments = chronological(share.events);
    const last = payments.at(-1);
    if (!last) continue;
    // An old pool row can also contain fresh deposits. Only a payment that
    // actually covered a charge or a completed transfer can have a residual.
    if (legacy) {
      let remaining = share.amount;
      for (const payment of payments) {
        const consumed = Prisma.Decimal.min(remaining, payment.amount);
        remaining = remaining.minus(consumed);
        const rest = payment.amount.minus(consumed);
        if (!rest.gt(0)) continue;
        const source = order.receipts.find((r) => r.id === payment.receiptId);
        if (
          !source ||
          source.funding ||
          (consumed.isZero() && !source.outgoingBalanceTransfers.some((t) => t.amount.gt(0)))
        )
          continue;
        claims.push({
          kind: 'LEGACY',
          subjectId: order.id,
          customerId,
          orderId: order.id,
          creditId: null,
          receiptId: source.id,
          amount: rest.negated(),
          basis: {
            original: source.usd.toFixed(2),
            used: consumed.toFixed(2),
            transfers: source.outgoingBalanceTransfers.map((t) => t.amount.toFixed(2)).sort(),
          },
        });
      }
      continue;
    }
    if (!share.amount.gt(0)) continue;
    // The same buyer may have acquired a second, still completely unpaid lot.
    // A payment on the first lot cannot make the new one eligible for rounding.
    for (const [subjectId, part] of share.parts) {
      if (!part.amount.gt(0)) continue;
      const events = chronological(part.events);
      const closing = events.at(-1);
      const difference = part.amount.minus(addMoney(events.map((p) => p.amount)));
      if (difference.isZero()) continue;
      if (!closing) continue;
      claims.push({
        kind: 'ORDER',
        subjectId,
        customerId,
        orderId: order.id,
        creditId: null,
        receiptId: closing.receiptId,
        amount: difference,
        basis: {
          billed: part.amount.toFixed(2),
          payments: events.map((p) => [p.receiptId, p.amount.toFixed(2)]),
        },
      });
    }
    // Bind an excess to the lots this receipt actually paid off. A later
    // unrelated lot of the same buyer must not free that money for matching.
    const excess = order.attributedPayments.filter(
      (p) => p.kind === 'EXCESS' && p.customerId === customerId && !p.allocationId,
    );
    for (const receiptId of new Set(excess.map((p) => p.receiptId))) {
      if (!receiptId) continue;
      const lots = [...share.parts].filter(([, part]) => part.events.has(receiptId));
      const closing = lots.at(-1);
      if (
        !closing ||
        !lots.every(([, part]) => {
          const events = chronological(part.events);
          return (
            events.at(-1)?.receiptId === receiptId && part.amount.eq(addMoney(events.map((e) => e.amount)))
          );
        })
      )
        continue;
      const rows = excess.filter((p) => p.receiptId === receiptId);
      const total = addMoney(rows.map((p) => p.amount));
      if (!total.gt(0)) continue;
      claims.push({
        kind: 'EXCESS',
        subjectId: closing[0],
        customerId,
        orderId: order.id,
        creditId: null,
        receiptId,
        amount: total.negated(),
        basis: {
          lots: lots.map(([id, part]) => [
            id,
            part.amount.toFixed(2),
            chronological(part.events).map((p) => [p.receiptId, p.amount.toFixed(2)]),
          ]),
          parts: rows.map((p) => p.id).sort(),
        },
      });
    }
  }
  return claims;
}
