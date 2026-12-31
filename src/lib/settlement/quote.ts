import type { DbTransactionClient as Tx } from '../transaction';
import { Prisma } from '@prisma/client';
import { addMoney, subtractMoney } from '../money';
import { activeSettlements, rounding } from './balance';
import {
  classifyPaymentType,
  SYSTEM_POOL_INVOICE_NOS,
  mapPaymentTypeClassificationToReceiptGenerator,
} from '../payment-type-classifier';
import { orderFacts, paymentShares } from './evidence';
import { withinLimits } from './limits';
import { readPolicy } from './policy';
import { holds } from './reconcile';

export type SigningQuote = {
  balanceBefore: number;
  balanceAfter: number;
  roundingAdjustment: number;
  suggestedPaymentType: ReturnType<typeof mapPaymentTypeClassificationToReceiptGenerator>;
};

// A forecast is not a settlement. Only the financial writer can post it after signing.
export async function signingQuotes(
  tx: Tx,
  orderId: string | null | undefined,
  buyerIds: string[],
  usd: number,
  signingId?: string,
) {
  const result = new Map<string, SigningQuote>();
  if (!orderId || !buyerIds.length || !(usd > 0) || !Number.isFinite(usd) || !tx.settlementAdjustment)
    return result;
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { ...orderFacts, paymentAllocationMode: true, settlements: activeSettlements },
  });
  if (!order || SYSTEM_POOL_INVOICE_NOS.has(order.invoice.invNo)) return result;
  const shares = paymentShares(order);
  if (!shares) return result;
  const customers = await tx.customer.findMany({
    where: { id: { in: buyerIds } },
    select: { id: true, ownerId: true },
  });
  const policy = await readPolicy(tx);
  const { blocks } = await holds(tx, [order], [], signingId);
  for (const buyer of customers) {
    const share = shares.get(buyer.id);
    if (!share || !share.amount.gt(0)) continue;
    const rule = policy.resolve(buyer.ownerId);
    const limits = rule && !blocks.has(order.id) ? rule : { minimum: 0, maximum: 0 };
    const before = share.amount.minus(addMoney([...share.events.values()].map((p) => p.amount))).toNumber();
    const raw = subtractMoney(before, usd);
    // Capped allocations cannot settle unused cash. A payment after an exact
    // payoff has no APPLIED entry and remains available in its entirety.
    const canApply = before > 0 || (!order.paymentAllocationMode && !order.relocations.length);
    let adjustment = canApply && withinLimits(raw.toNumber(), limits) ? raw : new Prisma.Decimal(0);
    if (share.parts.size > 1) {
      // Project the same chronological split as distribute(), without settling
      // an untouched instalment just because the aggregate due is small.
      let left = new Prisma.Decimal(usd);
      adjustment = new Prisma.Decimal(0);
      for (const [id, part] of share.parts) {
        const due = part.amount.minus(addMoney([...part.events.values()].map((p) => p.amount)));
        const used = Prisma.Decimal.min(left, Prisma.Decimal.max(0, due));
        const rest = due.minus(used);
        left = left.minus(used);
        if (used.gt(0)) {
          if (withinLimits(rest.toNumber(), limits)) adjustment = adjustment.plus(rest);
        } else if (rounding(order, buyer.id, id).eq(rest)) adjustment = adjustment.plus(rest);
      }
      if (left.gt(0) && left.lt(usd) && withinLimits(left.negated().toNumber(), limits))
        adjustment = adjustment.minus(left);
    }
    const balanceAfter = raw.minus(adjustment).toNumber();
    const type = classifyPaymentType({
      isFirstPayment: !share.events.size,
      isPoolOrder: false,
      isDepositPayment: false,
      limits: { minimum: 0, maximum: 0 },
      balanceAfter,
    });
    result.set(buyer.id, {
      balanceBefore: before,
      balanceAfter,
      roundingAdjustment: adjustment.toNumber(),
      suggestedPaymentType: mapPaymentTypeClassificationToReceiptGenerator(type),
    });
  }
  return result;
}
