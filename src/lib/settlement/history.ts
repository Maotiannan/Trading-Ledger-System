import type { Prisma } from '@prisma/client';
import { addMoney } from '../money';
import { isReceiptIncludedInOrderBalance } from '../order-balance';
import {
  classifyPaymentType,
  DEPOSIT_POOL_INVOICE_NO,
  SYSTEM_POOL_INVOICE_NOS,
  type PaymentTypeClassification,
} from '../payment-type-classifier';
import { activeSettlements, creditRounding } from './balance';
import { chronological, orderFacts, paymentShares } from './evidence';

export const timelineSelect = {
  ...orderFacts,
  settlements: activeSettlements,
  relocations: {
    ...orderFacts.relocations,
    select: { ...orderFacts.relocations.select, createdAt: true },
  },
  receipts: {
    select: {
      ...orderFacts.receipts.select,
      isDeposit: true,
      funding: {
        select: {
          id: true,
          active: true,
          originalOrderId: true,
          originalCustomerId: true,
          receivedAmount: true,
          credits: {
            select: {
              id: true,
              customerId: true,
              settlements: activeSettlements,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.OrderSelect;

type Order = Prisma.OrderGetPayload<{ select: typeof timelineSelect }>;
export type PaymentEvent = {
  balanceAfter: number;
  roundingAdjustment: number;
  type: PaymentTypeClassification;
};

// Historical receipts use actual contributions and recorded decisions, never today's limits.
// A receipt spent across different orders remains a receipt of its original order.
export function paymentTimeline(order: Order) {
  const timeline = new Map<string, PaymentEvent>();
  const shares = paymentShares(order);
  if (!shares) return timeline;
  const pool = SYSTEM_POOL_INVOICE_NOS.has(order.invoice.invNo);
  const byId = new Map(order.receipts.map((r) => [r.id, r]));
  // Undo later changes of liability for the event being displayed. Payments
  // inherited by a lot are already in that buyer's timeline, not the source's.
  const lots = order.relocations.map((m) => ({
    ...m,
    events: chronological(shares.get(m.customerId)!.parts.get(m.id)!.events),
  }));
  function historicalDue(id: string, time: number, balance: Prisma.Decimal) {
    for (const lot of lots) {
      if (lot.createdAt.getTime() <= time) continue;
      if (id === order.customerId) {
        const inherited = addMoney(lot.events.filter((e) => e.time <= time).map((e) => e.amount));
        balance = balance.plus(lot.amount).minus(inherited);
      } else if (id === lot.customerId && (!lot.events.length || lot.events[0].time > time)) {
        balance = balance.minus(lot.amount);
      }
    }
    return balance;
  }
  for (const [id, share] of shares) {
    const payments = chronological(share.events);
    let balance = share.amount;
    for (const [index, payment] of payments.entries()) {
      balance = balance.minus(payment.amount);
      const r = byId.get(payment.receiptId);
      if (!r) continue;
      const closed = order.settlements.filter((s) => s.customerId === id && s.receiptId === r.id);
      const surplus = addMoney(
        order.attributedPayments
          .filter(
            (p) => p.kind === 'EXCESS' && p.receiptId === r.id && p.customerId === id && !p.allocationId,
          )
          .map((p) => p.amount),
      );
      // Cash waiting to be matched is shown on its source receipt only. It
      // cannot lower the outstanding balance of an unrelated subsequent lot.
      const excessAdjustment = addMoney(closed.filter((c) => c.kind === 'EXCESS').map((c) => c.amount));
      let adjustment = addMoney(closed.map((c) => c.amount));
      balance = balance.minus(adjustment).plus(excessAdjustment);
      let after = historicalDue(id, payment.time, balance).minus(surplus).minus(excessAdjustment);
      // The original payment and its simultaneous allocations are immutable
      // evidence. The current credit can have been spent or transferred since.
      if (!pool && r.funding?.originalOrderId === order.id && r.funding.originalCustomerId === id) {
        const initial = order.paymentAllocations.filter(
          (a) =>
            a.state === 'APPLIED' &&
            a.funding.originalReceiptId === r.id &&
            a.appliedAt?.getTime() === r.createdAt.getTime(),
        );
        const residual = r.funding.receivedAmount.minus(addMoney(initial.map((a) => a.amount)));
        if (initial.length && residual.gt(0)) {
          const applied = new Set(initial.map((a) => a.creditId));
          const writtenOff = addMoney(
            r.funding.credits.filter((c) => applied.has(c.id) && c.customerId === id).map(creditRounding),
          );
          if (writtenOff.eq(residual)) adjustment = adjustment.minus(residual);
          else after = after.minus(residual);
        }
      }
      const first = index === 0;
      const part = {
        balanceAfter: after.toNumber(),
        roundingAdjustment: adjustment.toNumber(),
        type: classifyPaymentType({
          balanceAfter: after.toNumber(),
          limits: { minimum: 0, maximum: 0 },
          isPoolOrder: pool,
          isDepositPayment: pool && (r.isDeposit || order.invoice.invNo === DEPOSIT_POOL_INVOICE_NO),
          isFirstPayment: first,
        }),
      };
      const prior = timeline.get(r.id);
      if (prior) {
        // A split payment is final only if it closes every participating share.
        const closes = (t: PaymentTypeClassification) => t === 'Full payment' || t === 'Final';
        part.type =
          closes(prior.type) && closes(part.type)
            ? prior.type === 'Full payment' && part.type === 'Full payment'
              ? 'Full payment'
              : 'Final'
            : 'Std';
        part.balanceAfter = addMoney([part.balanceAfter, prior.balanceAfter]).toNumber();
        part.roundingAdjustment = addMoney([part.roundingAdjustment, prior.roundingAdjustment]).toNumber();
      }
      timeline.set(r.id, part);
    }
  }
  for (const r of order.receipts) {
    // A new, fully unused payment is not an event in the allocation ledger.
    // It still has a receipt; show the surplus without reclassifying a prior
    // payoff or deducting it a second time from subsequent payments.
    if (
      !pool &&
      !timeline.has(r.id) &&
      r.customerId &&
      !r.needsCustomerFix &&
      isReceiptIncludedInOrderBalance(r.status) &&
      r.usd.gt(0)
    ) {
      const share = shares.get(r.customerId);
      const unused = r.funding
        ? r.funding.active &&
          r.funding.originalOrderId === order.id &&
          r.funding.originalCustomerId === r.customerId &&
          r.funding.receivedAmount.eq(r.usd)
        : order.attributedPayments.some(
            (p) => p.kind === 'EXCESS' && p.receiptId === r.id && p.amount.eq(r.usd),
          );
      if (share && unused) {
        const previous = chronological(share.events).filter((p) => p.time <= r.createdAt.getTime());
        const prior = historicalDue(
          r.customerId,
          r.createdAt.getTime(),
          share.amount.minus(addMoney(previous.map((p) => p.amount))),
        );
        if (prior.lte(0))
          timeline.set(r.id, {
            type: r.isDeposit ? 'Deposit' : previous.length ? 'Std' : 'Initial',
            balanceAfter: prior.minus(r.usd).toNumber(),
            roundingAdjustment: 0,
          });
      }
    }
    if (!pool || !r.funding) continue;
    const creditAdjustment = addMoney(
      r.funding.credits
        .filter((c) => c.customerId === r.customerId)
        .flatMap((c) => c.settlements.map((s) => s.amount)),
    );
    if (creditAdjustment.isZero()) continue;
    const event = timeline.get(r.id);
    if (event) event.roundingAdjustment = addMoney([event.roundingAdjustment, creditAdjustment]).toNumber();
    else
      timeline.set(r.id, {
        type: 'Deposit',
        balanceAfter: 0,
        roundingAdjustment: creditAdjustment.toNumber(),
      });
  }
  return timeline;
}
