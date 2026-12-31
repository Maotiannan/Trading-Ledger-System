import type { OrderRelocationRequest } from '@prisma/client';
import type { DbTransactionClient as Tx } from '../transaction';
import type { CurrentUser } from '../request-auth';
import { getHierarchyScope } from '../user-hierarchy';
import { customerAccessWhere } from '../customer-scope';
import { isApiError } from '../api-error';
import { addMoney, toDecimal } from '../money';
import { conflict, denied, fingerprint, ledgerUser, profile, readBook, type Book, zero } from './book';
import type { Stored } from './service';
import { lotDue, projectedDue, relocationRules } from './settlement';

export const approvedBy = (u: CurrentUser) => u.role === 'ADMIN' && [1, 2].includes(u.level);

async function recipient(tx: Tx, user: CurrentUser, book: Book, stored: Stored) {
  const p = stored.proposal;
  const id =
    p.kind === 'REVOKE' ? book.view.history.find((m) => m.id === p.moveId)?.customerId : p.customerId;
  if (!id) denied();
  const result = await tx.customer.findFirst({
    where: { id, ...(await customerAccessWhere(user, tx)) },
    select: profile,
  });
  return result || denied();
}

function reviewBook(tx: Tx, user: CurrentUser, row: OrderRelocationRequest, stored: Stored) {
  const p = stored.proposal;
  const buyer =
    !stored.baseline && (p.kind === 'ALL' || p.kind === 'UNPAID' || p.kind === 'PART')
      ? { id: p.customerId, since: row.createdAt }
      : undefined;
  return readBook(tx, user, row.orderId, true, buyer);
}

// Resolve custody from current authorization, never by replacing the original applicant.
export async function responsibility(
  tx: Tx,
  book: Book,
  row: OrderRelocationRequest,
  stored: Stored,
  lock: boolean,
) {
  const owner = book.order.managedById || book.order.createdBy || row.requesterId;
  const ancestors = (await getHierarchyScope({ id: owner }, tx)).ancestorIds;
  const roots = await tx.user.findMany({
    where: { level: 1, role: 'ADMIN', disabledAt: null, ledgerAccess: true },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  const transfers = await tx.auditLog.findMany({
    where: { action: 'user.business_handover', targetId: row.requesterId, createdAt: { gte: row.createdAt } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, metadata: true },
  });
  const handover = transfers.find((t) => {
    const m = t.metadata as { recipientId?: string; resources?: { order?: { id: string }[] } } | null;
    return m?.recipientId === owner && m?.resources?.order?.some((o) => o.id === row.orderId);
  });
  const ids = new Set([row.requesterId, owner, ...ancestors, ...roots.map((u) => u.id)]);
  for (const id of ids) {
    try {
      if (lock) await tx.$queryRaw`SELECT id FROM User WHERE id = ${id} FOR UPDATE`;
      const user = await ledgerUser(tx, id);
      // Check actual visibility even when the owner is also the applicant.
      const own = await reviewBook(tx, user, row, stored);
      await recipient(tx, user, own, stored);
      if (own.revision !== book.revision) conflict();
      const route =
        id === row.requesterId
          ? null
          : id === owner
            ? handover
              ? 'HANDOVER'
              : 'OWNER'
            : user.level === 1
              ? 'ROOT'
              : 'MANAGER';
      const event =
        route && !handover
          ? await tx.user.findUnique({
              where: { id: row.requesterId },
              select: { disabledAt: true, updatedAt: true },
            })
          : null;
      const at = handover?.createdAt ?? event?.disabledAt ?? event?.updatedAt;
      return { ...user, route, routedAt: route && at && at >= row.createdAt ? at.toISOString() : null };
    } catch (e) {
      if (!isApiError(e) || e.status !== 403) throw e;
    }
  }
  denied();
}

export async function reviewContext(tx: Tx, user: CurrentUser, row: OrderRelocationRequest, lock = false) {
  const stored = row.proposal as Stored;
  const book = await reviewBook(tx, user, row, stored);
  const target = await recipient(tx, user, book, stored);
  const owner = await responsibility(tx, book, row, stored, lock);
  const canReview = approvedBy(user) && (await getHierarchyScope(user, tx)).ownerVisibleIds.has(owner.id);
  if (!canReview && user.id !== owner.id) denied();
  const move = book.order.relocations.find((m) => m.requestId === row.id);
  const initial = row.preview as {
    amount: string;
    before: string;
    paid: string;
    originalMark: string;
    previousDue: string;
    previousPaid: string;
  };
  const p = stored.proposal;
  const financial = ['PART', 'UNPAID', 'ALL'].includes(p.kind);
  const legacy = financial && !stored.baseline;
  if ((financial && !legacy && !move?.pendingMode) || (move && move.customerId !== target.id)) conflict();
  const full = move
    ? move.pendingMode === 'FULL'
    : p.kind !== 'PART' || toDecimal(p.amount).eq(initial.before);
  const original = book.shares[0];
  const recipientShare = book.shares.find((s) => s.customerId === target.id);
  const base = stored.baseline;
  const oldPaid = addMoney(book.payments.filter((p) => p.r.createdAt < row.createdAt).map((p) => p.used));
  const legacyKnown =
    legacy &&
    oldPaid.eq(initial.previousPaid) &&
    book.view.orderNo === (row.preview as { orderNo: string }).orderNo &&
    book.customer.mark === initial.originalMark &&
    book.order.relocations.every((m) => m.createdAt < row.createdAt);
  const entries = book.payments.flatMap(
    ({ r, uses, original: remaining, attribution, used, legacyTicket }) => {
      if (
        !financial ||
        base?.receipts.includes(r.id) ||
        used.lte(0) ||
        (legacy && r.createdAt < row.createdAt && p.kind !== 'ALL')
      )
        return [];
      const own = move ? attribution.find((a) => a.relocationId === move.id && a.kind === 'PAYMENT') : null;
      const fromOriginal =
        remaining.gt(0) && (legacy || (r.customerId === book.customer.id && r.orderId === row.orderId));
      if (!own && !fromOriginal) return [];
      const direct =
        !r.funding || (uses.length === 1 && !uses[0].planId && uses[0].funding.originalReceiptId === r.id);
      const inherited = legacy && r.createdAt < row.createdAt;
      const uncertain =
        legacy &&
        !legacyTicket &&
        !inherited &&
        (!legacyKnown ||
          r.createdAt.getTime() === row.createdAt.getTime() ||
          !direct ||
          r.customerId !== target.id);
      const laterPayment = legacy && !inherited && direct && r.orderId === row.orderId;
      const editable = !!(
        !legacyTicket &&
        direct &&
        r.orderId === row.orderId &&
        (own
          ? own.amount.eq(used) && !full
          : fromOriginal &&
            remaining.eq(used) &&
            !attribution.some((a) => a.kind === 'ORIGINAL') &&
            (!full || uncertain))
      );
      return [
        {
          id: r.id,
          no: r.receiptNo,
          amount: (own?.amount || remaining).toFixed(2),
          from: own ? target.id : book.customer.id,
          editable,
          uncertain,
          laterPayment,
          defaultId: own || legacyTicket || (legacy && full && !uncertain) ? target.id : book.customer.id,
        },
      ];
    },
  );
  const paid = addMoney(move?.payments.map((a) => a.amount) || []);
  const parts = book.order.attributedPayments;
  const refunds = move ? parts.filter((a) => a.relocationId === move.id && a.kind !== 'INHERITED') : [];
  // Older excess entries had no move link. Only a receipt allocated exclusively to this
  // pending move proves its destination; never infer it from time, amount or MARK.
  if (move)
    for (const payment of book.payments) {
      const paid = payment.attribution.filter((a) => a.kind === 'PAYMENT');
      if (paid.length && paid.every((a) => a.relocationId === move.id)) {
        refunds.push(
          ...payment.attribution.filter(
            (a) => !a.relocationId && a.kind === 'EXCESS' && a.customerId === move.customerId,
          ),
        );
      }
    }
  const legacyReturns = entries.filter((e) => e.laterPayment && e.defaultId === target.id && !e.uncertain);
  const returned = addMoney(move ? refunds.map((p) => p.amount) : legacyReturns.map((e) => e.amount));
  const released =
    move && move.amount.lt(initial.amount)
      ? await tx.orderPaymentAttribution.aggregate({
          where: {
            orderId: row.orderId,
            relocationId: move.id,
            kind: 'REPRICE_RELEASED',
            closedAt: { not: null },
          },
          _sum: { amount: true },
        })
      : null;
  const ownerChanged = owner.id !== row.requesterId;
  const rules = await relocationRules(tx, book.customer.ownerId, target.ownerId);
  const inherited = addMoney(move?.payments.filter(p=>p.kind==='INHERITED').map(p=>p.amount) ?? []);
  const projected = move ? {
    originalDue: projectedDue(original.amount, original.paid, rules.source).toFixed(2),
    targetDue: (recipientShare?.due || zero).minus(lotDue(book.order, move).due)
      .plus(projectedDue(move.amount, paid, rules.target)).toFixed(2),
    inheritedSurplus: inherited.gt(move.amount) ? inherited.minus(move.amount).toFixed(2) : '0.00',
  } : null;
  const reviewRevision = fingerprint([row.id, row.revision, book.revision, target, owner.id, rules, projected]);
  const labelsChanged =
    financial &&
    (book.view.orderNo !== (row.preview as { orderNo: string }).orderNo ||
      initial.originalMark !== book.customer.mark ||
      target.mark !== (row.preview as { targetMark: string }).targetMark);
  const mismatch =
    (legacy &&
      (entries.some((e) => e.uncertain && !e.editable) ||
        book.order.orderNo !== (row.preview as { orderNo: string }).orderNo ||
        initial.originalMark !== book.customer.mark)) ||
    (!!base &&
      (base.originalId !== book.customer.id ||
        base.invoiceId !== book.order.invoiceId ||
        base.orderNo !== book.order.orderNo));
  const insufficient =
    financial &&
    !full &&
    (move
      ? move.amount.lt(initial.amount)
      : original.due
          .plus(addMoney(entries.filter((e) => e.editable || e.defaultId === target.id).map((e) => e.amount)))
          .lt(initial.amount));
  const staleRevoke =
    p.kind === 'REVOKE' && !book.order.relocations.some((m) => m.id === p.moveId && !m.pendingMode);
  const hold =
    book.view.hold ||
    (staleRevoke ? 'REVOKED' : null) ||
    (mismatch || labelsChanged
      ? 'IDENTITY'
      : move?.amount.isZero()
        ? 'ZERO'
        : insufficient
          ? 'INSUFFICIENT'
          : null);
  const canReject =
    !financial ||
    (!book.view.hold &&
      (!base || (base.originalId === book.customer.id && base.invoiceId === book.order.invoiceId)) &&
      !entries.some((e) => e.uncertain && !e.editable));
  const problemReceipts = book.payments
    .filter(
      (payment) =>
        payment.ownershipConflict ||
        (move &&
          refunds.some(
            (a) =>
              a.receiptId === payment.r.id &&
              (payment.r.customerId !== target.id ||
                a.customerId !== target.id ||
                base?.receipts.includes(payment.r.id)),
          )),
    )
    .map((p) => p.r.receiptNo || p.r.id);
  const current = {
    reviewRevision,
    projected,
    canReview,
    financial,
    canReject: canReject && problemReceipts.length === 0,
    problemReceipts,
    returnCount: move ? new Set(refunds.map((p) => p.receiptId)).size : legacyReturns.length,
    orderNo: book.view.orderNo,
    ownerChanged,
    owner: owner.name,
    route: owner.route,
    routedAt: owner.routedAt,
    legacy,
    full,
    entries,
    hold: problemReceipts.length ? 'OWNERSHIP' : hold,
    orderAmount: book.view.amount,
    currentDue: book.view.due,
    currentPaid: book.view.paid,
    originalId: book.customer.id,
    originalMark: book.customer.mark,
    targetId: target.id,
    targetMark: target.mark,
    amount: move?.amount.toFixed(2) ?? initial.amount,
    applied: paid.toFixed(2),
    returned: returned.toFixed(2),
    releasedAtReprice: (released?._sum.amount ?? zero).toFixed(2),
    originalDue: original.due.toFixed(2),
    targetDue: (recipientShare?.due || zero).toFixed(2),
    changed: !base || base.postRevision !== reviewRevision || !!hold,
  };
  return { current, book, move, owner, stored, financial, refunds };
}

export type Review = Awaited<ReturnType<typeof reviewContext>>;
export type ReviewView = Review['current'];

export async function adjustPayments(tx: Tx, ctx: Review, assignments: Record<string, string>) {
  const { current: c, book, move } = ctx;
  if (!move) conflict();
  let delta = zero;
  const changes = Object.entries(assignments).flatMap(([id, to]) => {
    const entry = c.entries.find((e) => e.id === id);
    if (!entry?.editable || ![c.targetId, c.originalId].includes(to)) conflict();
    if (entry.from === to) return [];
    const payment = book.payments.find((p) => p.r.id === id)!;
    const amount = toDecimal(entry.amount);
    delta = delta.plus(to === c.targetId ? amount : amount.negated());
    return [{ payment, amount, to }];
  });
  if ((delta.gt(0) && delta.gt(move.amount.minus(c.applied))) ||
      (delta.lt(0) && delta.negated().gt(c.originalDue)))
    conflict('归属金额超过剩余份额 / Payment exceeds remaining share');
  for (const { payment, amount, to } of changes) {
    const source = payment.attribution.find((a) => a.relocationId === move.id);
    if (source)
      await tx.orderPaymentAttribution.update({
        where: { id: source.id, closedAt: null },
        data: { closedAt: new Date() },
      });
    await tx.orderPaymentAttribution.create({
      data: {
        orderId: book.order.id,
        customerId: to,
        receiptId: payment.r.id,
        allocationId: payment.uses[0]?.id,
        amount,
        relocationId: to === c.targetId ? move.id : null,
        kind: to === c.targetId ? 'PAYMENT' : 'ORIGINAL',
      },
    });
  }
}
