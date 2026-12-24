import { Prisma } from '@prisma/client';
import type { CurrentUser } from '../request-auth';
import type { DbTransactionClient as Tx } from '../transaction';
import { recordAuditEventInTransaction } from '../audit';
import { lockOrderBalances } from '../order-balance-lock';
import { updateOrderBalance } from '../order-balance-service';
import { authorizeAllocationWrite } from '../prepayments/write-context';
import { refreshPendingPaymentNotifications } from '../prepayments/notifications';
import { refreshInvoiceNotificationsInTransaction } from '../email/email-notification-projector';
import { addMoney, toDecimal } from '../money';
import { writePendingPrice } from './collection';
import { conflict, denied, ledgerUser, lockParticipants, readBook, type Book } from './book';

// Only the actual payer can receive surplus. Never release inherited or plan-backed funds.
async function releaseExcess(tx: Tx, book: Book, moveId: string, excess: Prisma.Decimal) {
  const orderId = book.order.id;
  const rows = book.order.attributedPayments
    .filter((p) => p.relocationId === moveId && p.kind === 'PAYMENT')
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
  for (const p of rows) {
    if (excess.lte(0)) break;
    const receipt = book.payments.find((r) => r.r.id === p.receiptId)?.r;
    if (!receipt || receipt.customerId !== p.customerId) conflict();
    const amount = Prisma.Decimal.min(p.amount, excess);
    const remaining = p.amount.minus(amount);
    const now = new Date();
    await tx.orderPaymentAttribution.update({
      where: { id: p.id, closedAt: null },
      data: remaining.gt(0) ? { amount: remaining } : { closedAt: now },
    });
    if (p.allocationId) {
      const a = book.order.paymentAllocations.find((a) => a.id === p.allocationId);
      if (!a || a.planId || a.credit.customerId !== p.customerId || !a.amount.eq(p.amount)) conflict();
      await tx.prepaymentAllocation.update({
        where: { id: a.id, state: 'APPLIED' },
        data: remaining.gt(0) ? { amount: remaining } : { state: 'RELEASED', releasedAt: now },
      });
      // This surplus is already available. Keep proof for review, never an open claim.
      await tx.orderPaymentAttribution.create({
        data: {
          orderId,
          relocationId: moveId,
          receiptId: p.receiptId,
          allocationId: a.id,
          customerId: p.customerId,
          kind: 'REPRICE_RELEASED',
          amount,
          closedAt: now,
        },
      });
    } else {
      await tx.orderPaymentAttribution.create({
        data: {
          orderId,
          relocationId: moveId,
          receiptId: p.receiptId,
          customerId: p.customerId,
          kind: 'EXCESS',
          amount,
        },
      });
    }
    excess = excess.minus(amount);
  }
  if (excess.gt(0)) conflict('不能减少其他客户的已付份额 / Cannot reduce another buyer’s payments');
}

type PriceTarget = {
  id: string;
  customerId: string | null;
  invoiceId: string | null;
  orderNo: string;
  invNo?: string;
  amount: number;
};
export async function resizePending(tx: Tx, actor: CurrentUser, target: PriceTarget) {
  const id = target.id;
  if (
    !tx.orderRelocation ||
    !(await tx.orderRelocation.findFirst({
      where: { orderId: id, revokedAt: null, pendingMode: { not: null } },
    }))
  )
    return null;
  await lockOrderBalances(tx, [id]);
  await lockParticipants(tx, id, [actor.id]);
  const current = await ledgerUser(tx, actor.id);
  if (actor.sessionVersion !== undefined && current.sessionVersion !== actor.sessionVersion) denied();
  const book = await readBook(tx, current, id);
  const { order } = book;
  const price = toDecimal(target.amount).toDecimalPlaces(2);
  if (
    book.view.hold ||
    price.lte(0) ||
    order.customerId !== target.customerId ||
    order.invoiceId !== target.invoiceId ||
    order.orderNo !== target.orderNo ||
    (target.invNo !== undefined && target.invNo !== order.invoice.invNo)
  )
    conflict(
      '审批期间只可单独调整金额，请先核对订单及付款 / Verify the order and payments. Only a price change is allowed during review.',
    );
  const delta = price.minus(order.amount);
  const pending = order.relocations.filter((m) => m.pendingMode);
  // A newly reserved remainder follows future deltas, not shares freed by another rejection.
  const full = pending.filter((m) => m.pendingMode === 'FULL').at(-1);
  let deficit = delta.negated().minus(book.shares[0].due);
  const adjustments = [];
  for (const move of full ? [full] : pending.slice().reverse()) {
    if (!full && deficit.lte(0)) break;
    const change = full ? delta : Prisma.Decimal.min(move.amount, deficit).negated();
    const amount = move.amount.plus(change);
    if (amount.lt(0)) conflict('不可侵占其他客户的份额 / Cannot consume another buyer’s share');
    const excess = Prisma.Decimal.max(0, addMoney(move.payments.map((p) => p.amount)).minus(amount));
    await releaseExcess(tx, book, move.id, excess);
    await tx.orderRelocation.update({
      where: { id: move.id, revokedAt: null, pendingMode: move.pendingMode },
      data: { amount },
    });
    adjustments.push({
      moveId: move.id,
      before: move.amount.toFixed(2),
      after: amount.toFixed(2),
      excess: excess.toFixed(2),
    });
    deficit = deficit.plus(change);
  }
  if (!full && deficit.gt(0)) conflict();
  authorizeAllocationWrite(tx);
  const data = await writePendingPrice(tx, id, price.toFixed(2));
  await updateOrderBalance(id, tx, { actorId: actor.id, source: 'RELOCATION_REPRICE' });
  await refreshPendingPaymentNotifications(tx, [id], actor.id);
  await refreshInvoiceNotificationsInTransaction(tx, { actorId: actor.id, invoiceId: order.invoiceId });
  await readBook(tx, current, id);
  await recordAuditEventInTransaction(tx, {
    action: 'RELOCATION_REPRICE',
    targetType: 'ORDER',
    targetId: id,
    actorId: actor.id,
    metadata: { before: order.amount.toFixed(2), after: price.toFixed(2), adjustments },
  });
  return data;
}
