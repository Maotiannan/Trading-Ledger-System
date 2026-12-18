import { refreshInvoiceNotificationsInTransaction } from '../email/email-notification-projector';
import { z } from 'zod';
import { type OrderRelocationRequest } from '@prisma/client';
import type { CurrentUser } from '@/lib/request-auth';
import { db } from '@/lib/db';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { customerAccessWhere } from '@/lib/customer-scope';
import { isApiError } from '@/lib/api-error';
import { runFinancialTransaction, type DbTransactionClient as Tx } from '@/lib/transaction';
import { lockOrderBalances } from '@/lib/order-balance-lock';
import { updateOrderBalance } from '@/lib/order-balance-service';
import { recordAuditEventInTransaction } from '@/lib/audit';
import { refreshPendingPaymentNotifications } from '@/lib/prepayments/notifications';
import { addMoney, toDecimal } from '@/lib/money';
import {
  conflict,
  denied,
  fingerprint,
  ledgerUser,
  lockParticipants,
  profile,
  readBook,
  zero,
  type Book,
} from './book';
import { distribute } from './portions';

const id = z.string().min(1).max(191);
const target = { customerId: id };
const proposal = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ALL'), ...target }),
  z.object({ kind: z.literal('UNPAID'), ...target }),
  z.object({ kind: z.literal('PART'), amount: z.string().regex(/^\d{1,16}(\.\d{1,2})?$/), ...target }),
  z.object({ kind: z.literal('PAID'), receiptIds: z.array(id).min(1).max(500), ...target }),
  z.object({ kind: z.literal('REVOKE'), moveId: id }),
  z.object({ kind: z.literal('MATCH'), partId: id, ...target }),
]);
const change = z.object({ orderId: id, proposal, note: z.string().trim().max(500).default('') });
const input = z.discriminatedUnion('action', [
  change.extend({ action: z.literal('preview') }),
  change.extend({ action: z.literal('submit'), requestId: z.string().uuid(), revision: id }),
  z.object({ action: z.enum(['approve', 'reject']), requestId: id }),
]);
type Plan = z.infer<typeof proposal>;
type Stored = { proposal: Plan; note: string };

async function check(tx: Tx, user: CurrentUser, book: Book, plan: Plan) {
  const { order, shares, payments, customer, view } = book;
  if (view.blocked) conflict('存在待签、审批、冻结或转款 / Pending signatures, review, holds or transfers');
  const original = shares[0];
  const undo = plan.kind === 'REVOKE' ? order.relocations.find((m) => m.id === plan.moveId) : null;
  const match =
    plan.kind === 'MATCH'
      ? order.attributedPayments.find((p) => p.id === plan.partId && !p.relocationId && p.kind !== 'ORIGINAL')
      : null;
  const customerId = plan.kind === 'REVOKE' ? undo?.customerId : plan.customerId;
  if (!customerId || (customerId === customer.id && !match)) conflict();
  const recipient = await tx.customer.findFirst({
    where: { id: customerId, ...await customerAccessWhere(user, tx) },
    select: profile,
  });
  if (!recipient) denied();
  const eligible = new Set(view.receipts.filter((p) => p.eligible).map((p) => p.id));
  const selected = payments.filter(
    (p) => eligible.has(p.r.id) && (plan.kind === 'ALL' || (plan.kind === 'PAID' && plan.receiptIds.includes(p.r.id))),
  );
  if (plan.kind === 'PAID' && selected.length !== plan.receiptIds.length) conflict();
  let paid = addMoney(selected.map((p) => p.original));
  if (plan.kind === 'ALL' && !paid.eq(original.paid))
    conflict('有部分付款已经改变归属，请先撤销相关转移 / Revoke existing payment relocations first');
  let due =
    plan.kind === 'PART' ? toDecimal(plan.amount) : plan.kind === 'UNPAID' || plan.kind === 'ALL' ? original.due : zero;
  let returned = zero;
  if (undo) {
    paid = addMoney(undo.payments.map((p) => p.amount));
    returned = addMoney(undo.payments.filter((p) => p.kind !== 'INHERITED').map((p) => p.amount));
    due = undo.amount.minus(paid);
  } else if (match) {
    const share = shares.find((s) => s.customerId === customerId);
    if (match.kind === 'EXCESS' && match.customerId !== customerId)
      conflict('多付只能抵扣付款人欠款 / Surplus belongs to the payer');
    if (!share || share.due.lt(match.amount)) conflict('可匹配欠款不足 / Insufficient outstanding amount');
    paid = match.amount;
  } else if (plan.kind === 'MATCH' || plan.kind === 'REVOKE' || due.gt(original.due)) conflict();
  const amount = paid.plus(due);
  if (amount.lte(0)) conflict('没有可转金额 / Nothing to transfer');
  const targetShare = shares.find((s) => s.customerId === customerId);
  const targetDue = targetShare?.due || zero;
  const preview = {
    orderNo: order.orderNo,
    previousDue: view.due,
    previousPaid: view.paid,
    invoiceNo: order.invoice.invNo,
    originalMark: customer.mark,
    targetMark: recipient.mark,
    kind: plan.kind,
    amount: amount.toFixed(2),
    paid: paid.toFixed(2),
    due: due.toFixed(2),
    returned: returned.toFixed(2),
    before: original.due.toFixed(2),
    after: (undo
      ? original.due.plus(due).plus(returned)
      : match
        ? original.due.minus(customerId === customer.id ? paid : 0)
        : original.due.minus(due)
    ).toFixed(2),
    targetBefore: targetDue.toFixed(2),
    targetAfter: (undo ? targetDue.minus(due) : match ? targetDue.minus(paid) : targetDue.plus(due)).toFixed(2),
    receipts: payments
      .filter(
        (p) => selected.includes(p) || p.attribution.some((a) => a.id === match?.id || a.relocationId === undo?.id),
      )
      .map((p) => p.r.receiptNo),
  };
  return {
    revision: fingerprint([view.revision, plan, recipient]),
    preview,
    undo,
    match,
    selected,
    amount,
    customerId,
  };
}

async function apply(
  tx: Tx,
  book: Book,
  checked: Awaited<ReturnType<typeof check>>,
  requestId: string,
  actorId: string,
) {
  const { order, customer } = book;
  const orderId = order.id;
  const { undo, match, selected, amount, customerId } = checked;
  const now = new Date();
  if (undo) {
    await tx.orderRelocation.update({ where: { id: undo.id, revokedAt: null }, data: { revokedAt: now } });
    for (const p of order.attributedPayments.filter((p) => p.relocationId === undo.id)) {
      await tx.orderPaymentAttribution.update({ where: { id: p.id, closedAt: null }, data: { closedAt: now } });
      if (p.kind === 'INHERITED') continue;
      if (p.allocationId) {
        const a = order.paymentAllocations.find((a) => a.id === p.allocationId);
        if (!a || !a.amount.eq(p.amount) || a.planId) conflict();
        await tx.prepaymentAllocation.update({
          where: { id: a.id, state: 'APPLIED' },
          data: { state: 'RELEASED', releasedAt: now },
        });
      } else {
        await tx.orderPaymentAttribution.create({
          data: {
            orderId,
            customerId: book.payments.find((x) => x.r.id === p.receiptId)?.r.customerId || customerId,
            receiptId: p.receiptId,
            amount: p.amount,
            kind: 'UNMATCHED',
          },
        });
      }
    }
  } else if (match) {
    await tx.orderPaymentAttribution.update({ where: { id: match.id, closedAt: null }, data: { closedAt: now } });
    if (customerId === customer.id) {
      await tx.orderPaymentAttribution.create({
        data: { orderId, customerId, receiptId: match.receiptId, amount, kind: 'ORIGINAL' },
      });
    } else {
      const split = distribute(order.relocations, customerId, amount);
      if (!split.remainder.eq(0)) conflict();
      for (const row of split.rows)
        await tx.orderPaymentAttribution.create({
          data: { ...row, orderId, customerId, receiptId: match.receiptId, kind: 'MATCHED' },
        });
    }
  } else {
    const move = await tx.orderRelocation.create({
      data: { orderId, originalOrderId: orderId, originalCustomerId: customer.id, customerId, amount, requestId },
    });
    for (const p of selected)
      await tx.orderPaymentAttribution.create({
        data: {
          orderId,
          customerId,
          receiptId: p.r.id,
          kind: 'INHERITED',
          relocationId: move.id,
          amount: p.original,
        },
      });
  }
  await updateOrderBalance(orderId, tx);
  await refreshPendingPaymentNotifications(tx, [orderId], actorId);
  await refreshInvoiceNotificationsInTransaction(tx, { actorId, invoiceId: order.invoiceId });
}

const approvedBy = (u: CurrentUser) => u.role === 'ADMIN' && [1, 2].includes(u.level);
function response(r: OrderRelocationRequest) {
  return { requestId: r.id, status: r.status, preview: r.preview };
}
async function audit(tx: Tx, r: OrderRelocationRequest, user: CurrentUser) {
  await recordAuditEventInTransaction(tx, {
    actorId: user.id,
    action: 'ORDER_RELOCATION',
    targetType: 'ORDER',
    targetId: r.orderId,
    metadata: {
      requestId: r.id,
      status: r.status,
      requesterId: r.requesterId,
      proposal: r.proposal,
      preview: r.preview,
      revision: r.revision,
    },
  });
  return response(r);
}
export async function decideRelocation(current: CurrentUser, raw: unknown) {
  const parsed = input.safeParse(raw);
  if (!parsed.success) conflict('请核对转移内容 / Invalid relocation request');
  const command = parsed.data;
  return runFinancialTransaction(async (tx) => {
    const orderId =
      'orderId' in command
        ? command.orderId
        : (await tx.orderRelocationRequest.findUnique({ where: { id: command.requestId }, select: { orderId: true } }))
            ?.orderId;
    if (!orderId) denied();
    await lockOrderBalances(tx, [orderId]);
    // Re-read after waiting on the order: a concurrent submit/review may already have committed.
    const prior =
      command.action === 'preview'
        ? null
        : await tx.orderRelocationRequest.findUnique({ where: { id: command.requestId } });
    const plan = 'proposal' in command ? command.proposal : (prior?.proposal as Stored | undefined)?.proposal;
    await lockParticipants(
      tx,
      orderId,
      [current.id, ...(prior ? [prior.requesterId] : [])],
      plan && 'customerId' in plan ? plan.customerId : undefined,
    );
    const user = await ledgerUser(tx, current.id);
    if (current.sessionVersion !== undefined && current.sessionVersion !== user.sessionVersion) denied();
    if ('orderId' in command) {
      const { orderId, proposal, note } = command;

      const book = await readBook(tx, user, orderId);
      if (prior && command.action === 'submit') {
        if (
          prior.orderId !== orderId ||
          prior.requesterId !== user.id ||
          prior.revision !== command.revision ||
          fingerprint(prior.proposal) !== fingerprint({ proposal, note })
        )
          conflict();
        return response(prior);
      }
      const checked = await check(tx, user, book, proposal);
      checked.revision = fingerprint([checked.revision, note]);
      if (command.action === 'preview')
        return { status: 'PREVIEW', revision: checked.revision, preview: checked.preview };
      if (command.revision !== checked.revision) conflict();
      const direct = user.role === 'ADMIN' && user.level === 1;
      const row = await tx.orderRelocationRequest.create({
        data: {
          id: command.requestId,
          orderId,
          revision: command.revision,
          requesterId: user.id,
          proposal: { proposal, note },
          preview: checked.preview,
          status: direct ? 'APPLIED' : 'PENDING',
          reviewerId: direct ? user.id : null,
          decidedAt: direct ? new Date() : null,
        },
      });
      if (direct) await apply(tx, book, checked, row.id, user.id);
      return audit(tx, row, user);
    }
    if (!prior || !approvedBy(user) || !(await getHierarchyScope(user, tx)).ownerVisibleIds.has(prior.requesterId))
      denied();

    const status = command.action === 'approve' ? 'APPLIED' : 'REJECTED';
    if (prior.status !== 'PENDING') {
      if (prior.status === status && prior.reviewerId === user.id) return response(prior);
      conflict();
    }
    if (status === 'APPLIED') {
      const book = await readBook(tx, user, prior.orderId);
      const requester = await ledgerUser(tx, prior.requesterId);
      const stored = prior.proposal as Stored;
      const original = await readBook(tx, requester, prior.orderId);
      await check(tx, user, book, stored.proposal);
      const checked = await check(tx, requester, original, stored.proposal);
      if (fingerprint([checked.revision, stored.note]) !== prior.revision || book.revision !== original.revision)
        conflict();
      await apply(tx, book, checked, prior.id, user.id);
    }
    return audit(
      tx,
      await tx.orderRelocationRequest.update({
        where: { id: prior.id, status: 'PENDING' },
        data: { status, reviewerId: user.id, decidedAt: new Date() },
      }),
      user,
    );
  });
}
export async function relocationInbox(user: CurrentUser) {
  const owners = [...(await getHierarchyScope(user)).ownerVisibleIds];
  const rows = await db.orderRelocationRequest.findMany({
    where: { status: 'PENDING', requesterId: { in: approvedBy(user) ? owners : [user.id] } },
    orderBy: { createdAt: 'asc' },
  });
  if (!rows.length) return [];
  const staff = await db.user.findMany({
    where: { id: { in: rows.map((r) => r.requesterId) } },
    select: { id: true, name: true },
  });
  const inbox = [];
  for (const r of rows) {
    const stored = r.proposal as Stored;
    try {
      const book = await readBook(db, user, r.orderId);
      const targetId = 'customerId' in stored.proposal ? stored.proposal.customerId : null;
      if (
        targetId &&
        !(await db.customer.findFirst({ where: { id: targetId, ...await customerAccessWhere(user) }, select: { id: true } }))
      )
        continue;
      let changed = true;
      try {
        changed = fingerprint([(await check(db, user, book, stored.proposal)).revision, stored.note]) !== r.revision;
      } catch (e) {
        if (!isApiError(e) || e.status !== 409) throw e;
      }
      inbox.push({
        ...response(r),
        requester: staff.find((u) => u.id === r.requesterId)?.name,
        orderId: r.orderId,
        createdAt: r.createdAt,
        note: stored.note,
        canReview: approvedBy(user),
        currentDue: book.view.due,
        changed,
      });
    } catch (e) {
      if (!isApiError(e) || ![403, 409].includes(e.status)) throw e;
    }
  }
  return inbox;
}
