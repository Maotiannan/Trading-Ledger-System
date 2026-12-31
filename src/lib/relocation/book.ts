import { Prisma } from '@prisma/client';
import type { DbTransactionClient as Tx } from '@/lib/transaction';
import { createApiError } from '@/lib/api-error';
import { addMoney } from '@/lib/money';
import { activeMoves, portions } from './portions';
import { activeSettlements } from '../settlement/balance';
import { buildOrderVisibilityWhere, buildReceiptVisibilityWhere } from '@/lib/resource-visibility';
import { customerAccessWhere } from '@/lib/customer-scope';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import type { CurrentUser } from '@/lib/request-auth';
import { invoicePayloadHash } from '@/lib/integrations/mucont-invoice-contract';

export function conflict(message = '账务已变化，请重新核对 / Payments changed. Review again.'): never {
  throw createApiError({ code: 'CONFLICT', status: 409, message });
}
export function denied(): never {
  throw createApiError({
    code: 'FORBIDDEN',
    status: 403,
    message: '无权访问该订单或客户 / Order or customer access denied',
  });
}

export const fingerprint = (value: unknown) => invoicePayloadHash(JSON.parse(JSON.stringify(value)));
export const profile = {
  id: true,
  mark: true,
  name: true,
  companyName: true,
  orderName: true,
  phone: true,
  city: true,
  ownerId: true,
} as const;
export async function ledgerUser(tx: Tx, id: string) {
  const u = await tx.user.findFirst({
    where: { id, disabledAt: null, ledgerAccess: true },
    select: {
      id: true,
      role: true,
      level: true,
      email: true,
      name: true,
      parentId: true,
      createdById: true,
      sessionVersion: true,
    },
  });
  return u || denied();
}

// The caller holds the financial mutex and order lock. Customer edits do not use
// that mutex, so pin the original, historical and proposed buyers before reading.
export async function lockParticipants(tx: Tx, orderId: string, actors: string[], target?: string) {
  const original = await tx.order.findUnique({ where: { id: orderId }, select: { customerId: true } });
  const moves = await tx.orderRelocation.findMany({ where: { orderId }, select: { customerId: true } });
  const unmatched = await tx.orderPaymentAttribution.findMany({
    where: { orderId, closedAt: null, relocationId: null },
    select: { customerId: true },
  });
  const ids = [
    original?.customerId,
    target,
    ...moves.map((m) => m.customerId),
    ...unmatched.map((p) => p.customerId),
  ].filter((v): v is string => !!v);
  for (const id of [...new Set(actors)].sort())
    await tx.$queryRaw`SELECT id FROM User WHERE id = ${id} FOR UPDATE`;
  for (const id of [...new Set(ids)].sort())
    await tx.$queryRaw`SELECT id FROM Customer WHERE id = ${id} FOR UPDATE`;
}

export async function readBook(
  tx: Tx,
  user: CurrentUser,
  orderId: string,
  review = false,
  legacyBuyer?: { id: string; since: Date },
  restoredSurplus?: Prisma.Decimal,
) {
  const owners = [...(await getHierarchyScope(user, tx)).ownerVisibleIds];
  const order = await tx.order.findFirst({
    where: {
      id: orderId,
      ...buildOrderVisibilityWhere(owners),
      canceledAt: null,
      invoice: { canceledAt: null, invNo: { notIn: ['Un_Associated', 'DEPOSIT_POOL'] } },
    },
    include: {
      invoice: { select: { invNo: true } },
      mucontGroup: true,
      customer: { select: profile },
      relocations: activeMoves,
      settlements: activeSettlements,
      attributedPayments: { where: { closedAt: null }, orderBy: { id: 'asc' } },
      paymentAllocations: {
        where: { state: { in: ['APPLIED', 'RESERVED'] } },
        orderBy: { id: 'asc' },
        include: { credit: true, funding: true },
      },
    },
  });
  if (!order) denied();
  if (!order.customerId || order.needsCustomerFix || !order.customer || !order.amount.gt(0))
    conflict('请先修复订单客户与金额 / Resolve order identity and amount first');
  const customer = order.customer;
  const history = await tx.orderRelocation.findMany({
    where: { orderId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      customerId: true,
      amount: true,
      createdAt: true,
      revokedAt: true,
      requestId: true,
      pendingMode: true,
    },
  });
  const decisions = history.length
    ? await tx.orderRelocationRequest.findMany({
        where: { id: { in: history.map((m) => m.requestId) } },
        select: { id: true, requesterId: true, reviewerId: true, proposal: true },
      })
    : [];
  const actors = decisions.length
    ? await tx.user.findMany({
        where: { id: { in: decisions.flatMap((r) => [r.requesterId, r.reviewerId || '']) } },
        select: { id: true, name: true },
      })
    : [];
  function actorsFor(id: string) {
    const r = decisions.find((r) => r.id === id);
    return {
      requester: actors.find((a) => a.id === r?.requesterId)?.name,
      reviewer: actors.find((a) => a.id === r?.reviewerId)?.name,
      note: (r?.proposal as { note?: string } | undefined)?.note,
    };
  }
  const customerIds = {
    in: [
      ...new Set([
        customer.id,
        ...history.map((m) => m.customerId),
        ...order.attributedPayments.map((p) => p.customerId),
      ]),
    ],
  };
  const customers = await tx.customer.findMany({
    where: { id: customerIds, ...(await customerAccessWhere(user, tx)) },
    select: profile,
    orderBy: { id: 'asc' },
  });
  if (customers.length !== customerIds.in.length) denied();
  const linked = order.paymentAllocations;
  const receipts = await tx.receipt.findMany({
    where: { OR: [{ orderId }, { id: { in: linked.map((a) => a.funding.originalReceiptId) } }] },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      customerId: true,
      usd: true,
      receiptNo: true,
      createdBy: true,
      status: true,
      updatedAt: true,
      createdAt: true,
      orderId: true,
      generatedByBalanceTransfer: { select: { id: true } },
      funding: { select: { id: true } },
      isDeposit: true,
    },
  });
  const ids = { in: receipts.map((r) => r.id) };
  if (
    receipts.length &&
    (await tx.receipt.count({ where: { id: ids, ...buildReceiptVisibilityWhere(owners) } })) !==
      receipts.length
  )
    denied();
  const details = {
    in: (await tx.detailItem.findMany({ where: { receiptId: ids }, select: { detailId: true } })).map(
      (d) => d.detailId,
    ),
  };
  const ownershipConflict = linked.some(
    (a) =>
      a.state === 'APPLIED' &&
      a.credit.customerId !== customer.id &&
      !order.attributedPayments.some(
        (p) => p.allocationId === a.id && (p.customerId === a.credit.customerId || p.kind === 'ORIGINAL'),
      ),
  );
  const transferConflict = receipts.some(
    (r) =>
      r.status === 'SIGNING_PENDING' ||
      r.status === 'TRANSFERRED' ||
      r.generatedByBalanceTransfer ||
      r.receiptNo?.startsWith('TRANSFER-'),
  );
  const frozen = linked.some(
    (a) =>
      a.state !== 'APPLIED' ||
      !a.funding.active ||
      !a.funding.receiptId ||
      a.funding.receiptId !== a.funding.originalReceiptId,
  );
  const activeTransfer = !!(await tx.balanceTransfer.count({
    where: {
      state: { in: ['PENDING_SIGNATURE', 'COMPLETED', 'LEGACY'] },
      OR: [{ fromOrderId: orderId }, { toOrderId: orderId }, { sourceReceiptId: ids }],
    },
  }));
  const inReview = !!(
    (await tx.receiptEditRequest.count({ where: { receiptId: ids, status: 'PENDING' } })) ||
    (await tx.detailEditRequest.count({ where: { detailId: details, status: 'PENDING' } })) ||
    (await tx.deletionRequest.count({
      where: {
        status: 'PENDING',
        OR: [
          { targetType: 'RECEIPT', targetId: ids },
          { targetType: 'DETAIL', targetId: details },
        ],
      },
    }))
  );
  const reserved = !!(
    (await tx.prepaymentAllocation.count({
      where: { state: 'RESERVED', planId: { not: null }, funding: { originalReceiptId: ids } },
    })) ||
    (order.mucontGroup &&
      (await tx.prepaymentPlan.count({
        where: { state: 'RESERVED', invoiceBatchId: order.mucontGroup.invoiceBatchId },
      })))
  );
  let hold = receipts.some((r) => r.status === 'SIGNING_PENDING')
    ? 'SIGNATURE'
    : inReview
      ? 'REVIEW'
      : frozen || reserved
        ? 'FROZEN'
        : ownershipConflict
          ? 'OWNERSHIP'
          : activeTransfer || transferConflict
            ? 'TRANSFER'
            : null;
  const parts = order.attributedPayments;
  const payments = receipts.map((r) => {
    const uses = linked.filter((a) => a.funding.originalReceiptId === r.id && a.state === 'APPLIED');
    const attribution = parts.filter((p) => p.receiptId === r.id);
    const used =
      r.status === 'SIGNING_PENDING' ? zero : r.funding ? addMoney(uses.map((a) => a.amount)) : r.usd;
    const effective = attribution.filter(
      (p) => !(r.funding && p.allocationId && ['EXCESS', 'UNMATCHED', 'PENDING_RETURN'].includes(p.kind)),
    );
    const excluded = addMoney(
      effective
        .filter((p) => p.kind === 'EXCESS' || (!p.relocationId && p.kind !== 'ORIGINAL'))
        .map((p) => p.amount),
    );
    const original = used.minus(
      addMoney(effective.filter((p) => p.kind !== 'ORIGINAL').map((p) => p.amount)),
    );
    // Older applications did not create a share. Only a direct, intact ticket
    // naming this exact proposed buyer can be reconciled without other evidence.
    const legacyTicket =
      !!legacyBuyer &&
      r.customerId === legacyBuyer.id &&
      r.createdAt >= legacyBuyer.since &&
      r.orderId === orderId &&
      !r.funding &&
      !attribution.length &&
      !r.isDeposit &&
      original.gt(0);
    const ownershipConflict =
      original.lt(0) ||
      (!legacyTicket &&
        !r.funding &&
        original.gt(0) &&
        r.customerId !== customer.id &&
        !addMoney(attribution.filter((p) => p.kind === 'ORIGINAL').map((p) => p.amount)).eq(original));
    if (ownershipConflict) {
      if (!review) conflict('付款归属待核实 / Verify payment ownership');
      hold ||= 'OWNERSHIP';
    }
    return { r, uses, attribution, used: used.minus(excluded), original, legacyTicket, ownershipConflict };
  });
  const paid = addMoney(payments.map((p) => p.used));
  const due = order.amount.minus(paid);
  const shares = portions(order, due);
  if (shares.some((s) => {
    if (s.amount.lt(0) || s.paid.lt(0)) return true;
    if (s.due.gte(0)) return false;
    // ALL carries the original paid amount, including any settled overpayment.
    // During approval the adjustment is suspended. Require exact evidence of
    // the inherited difference; an unrelated legacy surplus remains blocked.
    if (s.customerId === customer.id && restoredSurplus?.eq(s.due.negated())) return false;
    return !order.relocations.some(m => m.customerId === s.customerId &&
      m.amount.minus(addMoney(m.payments.filter(p => p.kind === 'INHERITED').map(p => p.amount))).eq(s.due));
  })) {
    if (!review)
      conflict('请先处理历史多付或归属冲突 / Resolve legacy surplus or conflicting payments first');
    hold ||= 'SURPLUS';
  }
  const blocked = !!hold;
  function mark(id: string) {
    return customers.find((c) => c.id === id)?.mark || denied();
  }
  const revision = fingerprint({ order, customers, receipts, history, hold });
  const view = {
    direct: user.level === 1 && user.role === 'ADMIN',
    revision,
    orderId,
    orderNo: order.orderNo,
    invoiceNo: order.invoice.invNo,
    originalMark: customer.mark,
    amount: order.amount.toFixed(2),
    paid: paid.toFixed(2),
    due: addMoney(shares.map(s => s.due.gt(0) ? s.due : zero)).toFixed(2),
    blocked,
    hold,
    shares: shares.map((s) => ({
      customerId: s.customerId,
      mark: mark(s.customerId),
      pending: order.relocations.some((m) => m.customerId === s.customerId && m.pendingMode),
      amount: s.amount.toFixed(2),
      paid: s.paid.toFixed(2),
      due: s.due.toFixed(2),
    })),
    receipts: payments.map(({ r, attribution, original, used }) => ({
      id: r.id,
      no: r.receiptNo,
      amount: r.usd.toFixed(2),
      used: used.toFixed(2),
      eligible:
        original.gt(0) &&
        original.eq(used) &&
        attribution.every(
          (p) => p.kind === 'EXCESS' || p.kind === 'UNMATCHED' || p.kind === 'PENDING_RETURN',
        ),
      marks: [
        ...(original.gt(0) ? [customer.mark] : []),
        ...new Set(attribution.filter((p) => p.relocationId).map((p) => mark(p.customerId))),
      ],
    })),
    unassigned: parts
      .filter((p) => !p.relocationId && p.kind !== 'ORIGINAL' &&
        !(p.kind==='EXCESS' && !p.allocationId && order.settlements?.some(a=>a.kind==='EXCESS' &&
          a.customerId===p.customerId && a.receiptId===p.receiptId)))
      .map((p) => ({
        id: p.id,
        kind: p.kind,
        customerId: p.customerId,
        no: receipts.find((r) => r.id === p.receiptId)?.receiptNo,
        amount: p.amount.toFixed(2),
        mark: mark(p.customerId),
      })),
    history: history.map((m) => ({
      ...m,
      ...actorsFor(m.requestId),
      amount: m.amount.toFixed(2),
      mark: mark(m.customerId),
    })),
  };
  return { order, revision, customer, shares, payments, view };
}
export type Book = Awaited<ReturnType<typeof readBook>>;
export const zero = new Prisma.Decimal(0);
