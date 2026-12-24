import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { addMoney } from '../money';
import type { DbTransactionClient as Tx } from '../transaction';
import { conflict, type Book } from './book';
import { returnedCreditPrefix } from '../prepayments/sources';

type Payment = Book['payments'][number];
type Part = {
  id?: string;
  customerId?: string;
  kind?: string;
  receiptId: string | null;
  allocationId?: string | null;
  amount: Prisma.Decimal;
};

function verifyReceipt(payment: Payment): never {
  conflict('请核对收据归属及占用 / Verify receipt and allocations: ' + (payment.r.receiptNo || payment.r.id));
}

// Once a direct receipt has a funding root, readers count ONLY its allocations.
// Carry over every other portion, including unmatched holds, before making money available.
async function fundDirect(tx: Tx, book: Book, payment: Payment, rows: Part[], amount: Prisma.Decimal) {
  const { r, attribution } = payment;
  if (!r.customerId || rows.some((p) => p.allocationId)) verifyReceipt(payment);
  const others = attribution.filter((a) => !rows.some((p) => p.id === a.id));
  if (
    !addMoney(others.map((p) => p.amount))
      .plus(amount)
      .eq(r.usd) ||
    others.some((p) => p.allocationId)
  ) {
    verifyReceipt(payment);
  }
  const funding = await tx.receiptFunding.create({
    data: {
      receiptId: r.id,
      originalReceiptId: r.id,
      originalOrderId: book.order.id,
      originalCustomerId: r.customerId,
      receivedAmount: r.usd,
      receiptSnapshot: {
        receiptId: r.id,
        receiptNo: r.receiptNo,
        usd: r.usd.toFixed(2),
        orderId: book.order.id,
        customerId: r.customerId,
        createdAt: r.createdAt.toISOString(),
        createdBy: r.createdBy,
      },
    },
  });
  for (const p of others) {
    const applied = (!!p.relocationId && p.kind !== 'EXCESS') || p.kind === 'ORIGINAL';
    const credit = await tx.prepaymentCredit.create({
      data: {
        fundingId: funding.id,
        customerId: r.customerId,
        amount: p.amount,
      },
    });
    const allocation = await tx.prepaymentAllocation.create({
      data: {
        fundingId: funding.id,
        creditId: credit.id,
        amount: p.amount,
        ...(applied
          ? {
              state: 'APPLIED',
              orderId: book.order.id,
              appliedAt: r.createdAt,
              invoiceBatchId: book.order.mucontGroup?.invoiceBatchId,
              billingGroupId: book.order.mucontGroup?.billingGroupId,
            }
          : { state: 'RESERVED' }),
      },
    });
    await tx.orderPaymentAttribution.update({
      where: { id: p.id, closedAt: null },
      data: { allocationId: allocation.id },
    });
  }
  return funding.id;
}

async function releaseAllocated(tx: Tx, book: Book, payment: Payment, rows: Part[], now: Date) {
  const { r, uses } = payment;
  const fundingId = r.funding!.id;
  for (const part of rows) {
    const reserved = part.kind === 'EXCESS' && part.allocationId;
    const a = reserved
      ? await tx.prepaymentAllocation.findFirst({
          where: { id: reserved, orderId: null, state: 'RESERVED' },
          include: { funding: true, credit: true },
        })
      : uses.find((row) => row.id === part.allocationId);
    if (
      !a ||
      a.planId ||
      a.fundingId !== fundingId ||
      a.credit.fundingId !== fundingId ||
      a.funding.originalOrderId !== book.order.id ||
      a.funding.originalCustomerId !== r.customerId ||
      a.credit.customerId !== r.customerId ||
      !a.funding.receivedAmount.eq(r.usd) ||
      !a.amount.eq(part.amount)
    )
      verifyReceipt(payment);
    await tx.prepaymentAllocation.update({
      where: { id: a.id, state: a.state },
      data: { state: 'RELEASED', releasedAt: now },
    });
    const occupied = await tx.prepaymentAllocation.aggregate({
      where: { creditId: a.creditId, state: { in: ['APPLIED', 'RESERVED'] } },
      _sum: { amount: true },
    });
    const changed = await tx.prepaymentCredit.updateMany({
      where: { id: a.creditId, amount: { gte: part.amount.plus(occupied._sum.amount ?? 0) } },
      data: { amount: { decrement: part.amount } },
    });
    if (changed.count !== 1) verifyReceipt(payment);
  }
  return fundingId;
}

// Called only after the request and the exact review revision have been locked and checked.
export async function depositRejectedPayments(
  tx: Tx,
  book: Book,
  parts: Part[],
  buyer: string,
  moveId: string | null,
  now: Date,
) {
  for (const receiptId of new Set(parts.map((p) => p.receiptId))) {
    const payment = book.payments.find((p) => p.r.id === receiptId);
    if (!payment) conflict();
    const { r } = payment;
    const rows = parts.filter((p) => p.receiptId === receiptId);
    const amount = addMoney(rows.map((p) => p.amount));
    if (
      !r.customerId ||
      r.orderId !== book.order.id ||
      r.isDeposit ||
      amount.lte(0) ||
      amount.gt(r.usd) ||
      (moveId &&
        (buyer !== r.customerId ||
          rows.some((p) => p.customerId !== buyer || (p.kind !== 'PAYMENT' && p.kind !== 'EXCESS'))))
    )
      verifyReceipt(payment);
    const fundingId = r.funding
      ? await releaseAllocated(tx, book, payment, rows, now)
      : await fundDirect(tx, book, payment, rows, amount);
    for (const p of rows)
      if (p.id) {
        await tx.orderPaymentAttribution.update({
          where: { id: p.id, closedAt: null },
          data: { closedAt: now },
        });
      }
    // One event id joins the closed timeline entry to its own detached lot, even after partial use.
    const id = returnedCreditPrefix + randomUUID();
    await tx.prepaymentCredit.create({ data: { id, fundingId, customerId: buyer, amount } });
    await tx.orderPaymentAttribution.create({
      data: {
        id,
        orderId: book.order.id,
        receiptId: r.id,
        customerId: buyer,
        relocationId: moveId,
        kind: 'POOL_RETURN',
        amount,
        closedAt: now,
      },
    });
    const total = await tx.prepaymentCredit.aggregate({ where: { fundingId }, _sum: { amount: true } });
    if (!total._sum.amount?.eq(r.usd)) verifyReceipt(payment);
  }
}
