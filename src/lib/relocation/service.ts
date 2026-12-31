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
import { depositRejectedPayments } from './returns';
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
import { adjustPayments, approvedBy, reviewContext, type Review } from './review';
import { distribute } from './portions';
import { lotDue, projectedDue, relocationRules } from './settlement';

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
  z.object({
    action: z.enum(['approve', 'reject']),
    requestId: id,
    reviewRevision: id.optional(),
    assignments: z.record(id, id).default({}),
  }),
]);
type Plan = z.infer<typeof proposal>;
export type Stored = {
  proposal: Plan;
  note: string;
  baseline?: {
    receipts: string[];
    originalId: string;
    invoiceId: string;
    orderNo: string;
    postRevision?: string;
  };
};

async function check(tx: Tx, user: CurrentUser, book: Book, plan: Plan) {
  const { order, shares, payments, customer, view } = book;
  if (view.blocked) conflict('存在待签、审批、冻结或转款 / Pending signatures, review, holds or transfers');
  const original = shares[0];
  const undo = plan.kind === 'REVOKE' ? order.relocations.find((m) => m.id === plan.moveId) : null;
  if (undo?.pendingMode) conflict('请先处理待审批申请 / Review the pending request first');
  const match =
    plan.kind === 'MATCH'
      ? order.attributedPayments.find((p) => p.id === plan.partId && view.unassigned.some(row=>row.id===p.id))
      : null;
  const customerId = plan.kind === 'REVOKE' ? undo?.customerId : plan.customerId;
  if (!customerId || (customerId === customer.id && !match)) conflict();
  const recipient = await tx.customer.findFirst({
    where: { id: customerId, ...(await customerAccessWhere(user, tx)) },
    select: profile,
  });
  if (!recipient) denied();
  const eligible = new Set(view.receipts.filter((p) => p.eligible).map((p) => p.id));
  const selected = payments.filter(
    (p) =>
      eligible.has(p.r.id) &&
      (plan.kind === 'ALL' || (plan.kind === 'PAID' && plan.receiptIds.includes(p.r.id))),
  );
  if (plan.kind === 'PAID' && selected.length !== plan.receiptIds.length) conflict();
  let paid = addMoney(selected.map((p) => p.original));
  if (plan.kind === 'ALL' && !paid.eq(original.paid))
    conflict('有部分付款已经改变归属，请先撤销相关转移 / Revoke existing payment relocations first');
  let due =
    plan.kind === 'PART'
      ? toDecimal(plan.amount)
      : plan.kind === 'UNPAID' || plan.kind === 'ALL'
        ? original.due
        : zero;
  let returned = zero;
  if (undo) {
    paid = addMoney(undo.payments.map((p) => p.amount));
    returned = addMoney(undo.payments.filter((p) => p.kind !== 'INHERITED').map((p) => p.amount));
    due = undo.amount.minus(paid);
  } else if (match) {
    if (
      customerId !== customer.id &&
      distribute(
        order.relocations.filter((m) => !m.pendingMode),
        customerId,
        match.amount,
      ).remainder.gt(0)
    )
      conflict('待审批份额不能匹配旧款 / Approve the relocation before matching funds');
    if ((match.allocationId || match.kind === 'PENDING_RETURN') && match.customerId !== customerId)
      conflict('只能匹配原付款客户 / Match only to the original payer');
    const share = shares.find((s) => s.customerId === customerId);
    if (match.kind === 'EXCESS' && match.customerId !== customerId)
      conflict('多付只能抵扣付款人欠款 / Surplus belongs to the payer');
    if (!share || share.due.lt(match.amount)) conflict('可匹配欠款不足 / Insufficient outstanding amount');
    paid = match.amount;
  } else if (plan.kind === 'MATCH' || plan.kind === 'REVOKE' || due.gt(original.due)) conflict();
  // Moving the whole responsibility must preserve its face value. Adjustments
  // aren't receipts and are recalculated under the recipient's policy at commit.
  const amount = plan.kind === 'ALL' ? original.amount : paid.plus(due);
  if (plan.kind === 'PAID' && amount.gt(original.amount)) conflict('请选择整单转移 / Transfer the full responsibility instead');
  if (amount.lte(0)) conflict('没有可转金额 / Nothing to transfer');
  const targetShare = shares.find((s) => s.customerId === customerId);
  const targetDue = targetShare?.due || zero;
  const rules = await relocationRules(tx, customer.ownerId, recipient.ownerId);
  let after = original.due;
  let targetAfter = targetDue;
  if (undo) {
    due = lotDue(order, undo).due;
    after = projectedDue(original.amount.plus(undo.amount), original.paid.plus(paid).minus(returned), rules.source);
    targetAfter = targetDue.minus(due);
  } else if (match) {
    if (customerId === customer.id) {
      after = projectedDue(original.amount, original.paid.plus(paid), rules.source);
      targetAfter = after;
    } else {
      const split = distribute(order.relocations.filter(m => !m.pendingMode), customerId, paid);
      for (const part of split.rows) {
        const move = order.relocations.find(m => m.id === part.relocationId)!;
        const current = lotDue(order, move);
        targetAfter = targetAfter.minus(current.due).plus(
          projectedDue(move.amount, current.paid.plus(part.amount), rules.target),
        );
      }
    }
  } else {
    after = projectedDue(original.amount.minus(amount), original.paid.minus(paid), rules.source);
    due = projectedDue(amount, paid, rules.target);
    targetAfter = targetDue.plus(due);
  }
  const preview = {
    orderNo: order.orderNo,
    orderAmount: order.amount.toFixed(2),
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
    after: after.toFixed(2),
    targetBefore: targetDue.toFixed(2),
    targetAfter: targetAfter.toFixed(2),
    receipts: payments
      .filter(
        (p) =>
          selected.includes(p) ||
          p.attribution.some((a) => a.id === match?.id || a.relocationId === undo?.id),
      )
      .map((p) => p.r.receiptNo),
  };
  return {
    revision: fingerprint([view.revision, plan, recipient, rules, preview]),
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
  pendingMode?: string,
) {
  const { order, customer } = book;
  const orderId = order.id;
  const { undo, match, selected, amount, customerId } = checked;
  const now = new Date();
  if (undo) {
    await tx.orderRelocation.update({ where: { id: undo.id, revokedAt: null }, data: { revokedAt: now } });
    for (const p of order.attributedPayments.filter((p) => p.relocationId === undo.id)) {
      await tx.orderPaymentAttribution.update({
        where: { id: p.id, closedAt: null },
        data: { closedAt: now },
      });
      if (p.kind === 'INHERITED') continue;
      if (p.kind === 'LEGACY_PAYMENT') {
        await parkPayment(tx, book, p, customerId);
        continue;
      }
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
    await tx.orderPaymentAttribution.update({
      where: { id: match.id, closedAt: null },
      data: { closedAt: now },
    });
    if (match.allocationId) {
      const a = await tx.prepaymentAllocation.findUnique({
        where: { id: match.allocationId },
        include: { funding: true, credit: true },
      });
      if (
        !a ||
        a.orderId ||
        a.planId ||
        a.state !== 'RESERVED' ||
        !a.funding.active ||
        a.funding.receiptId !== match.receiptId ||
        (a.credit.customerId !== customerId &&
          !(
            match.kind === 'PENDING_RETURN' &&
            !a.credit.sourceId &&
            a.funding.originalOrderId === orderId &&
            a.funding.originalCustomerId === a.credit.customerId
          )) ||
        !a.amount.eq(amount)
      )
        conflict();
      const split = distribute(
        order.relocations.filter((m) => !m.pendingMode),
        customerId,
        amount,
      );
      if (split.remainder.gt(0)) conflict();
      await tx.prepaymentAllocation.update({
        where: { id: a.id, state: 'RESERVED' },
        data: { state: 'RELEASED', releasedAt: now },
      });
      for (const item of split.rows) {
        const allocation = await tx.prepaymentAllocation.create({
          data: {
            orderId,
            creditId: a.creditId,
            fundingId: a.fundingId,
            amount: item.amount,
            state: 'APPLIED',
            appliedAt: now,
            invoiceBatchId: order.mucontGroup?.invoiceBatchId,
            billingGroupId: order.mucontGroup?.billingGroupId,
          },
        });
        await tx.orderPaymentAttribution.create({
          data: {
            ...item,
            orderId,
            customerId,
            receiptId: match.receiptId,
            allocationId: allocation.id,
            kind: match.kind === 'PENDING_RETURN' ? 'LEGACY_PAYMENT' : 'MATCHED',
          },
        });
      }
    } else if (customerId === customer.id) {
      await tx.orderPaymentAttribution.create({
        data: { orderId, customerId, receiptId: match.receiptId, amount, kind: 'ORIGINAL' },
      });
    } else {
      const split = distribute(
        order.relocations.filter((m) => !m.pendingMode),
        customerId,
        amount,
      );
      if (!split.remainder.eq(0)) conflict();
      for (const row of split.rows)
        await tx.orderPaymentAttribution.create({
          data: {
            ...row,
            orderId,
            customerId,
            receiptId: match.receiptId,
            kind: match.kind === 'PENDING_RETURN' ? 'LEGACY_PAYMENT' : 'MATCHED',
          },
        });
    }
  } else {
    const move = await tx.orderRelocation.create({
      data: {
        pendingMode,
        orderId,
        originalOrderId: orderId,
        originalCustomerId: customer.id,
        customerId,
        amount,
        requestId,
      },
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

function response(r: OrderRelocationRequest) {
  return { requestId: r.id, status: r.status, preview: r.preview };
}
async function audit(tx: Tx, r: OrderRelocationRequest, user: CurrentUser, decision?: object) {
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
      decision,
    },
  });
  return response(r);
}
export async function decideRelocation(actor: CurrentUser, raw: unknown) {
  const parsed = input.safeParse(raw);
  if (!parsed.success) conflict('请核对转移内容 / Invalid relocation request');
  const command = parsed.data;
  return runFinancialTransaction(async (tx) => {
    const orderId =
      'orderId' in command
        ? command.orderId
        : (
            await tx.orderRelocationRequest.findUnique({
              where: { id: command.requestId },
              select: { orderId: true },
            })
          )?.orderId;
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
      [actor.id, ...(prior ? [prior.requesterId] : [])],
      plan && 'customerId' in plan ? plan.customerId : undefined,
    );
    const user = await ledgerUser(tx, actor.id);
    if (actor.sessionVersion !== undefined && actor.sessionVersion !== user.sessionVersion) denied();
    if ('orderId' in command) {
      const { orderId, proposal, note } = command;

      const book = await readBook(tx, user, orderId);
      if (prior && command.action === 'submit') {
        if (
          prior.orderId !== orderId ||
          prior.requesterId !== user.id ||
          prior.revision !== command.revision ||
          fingerprint([(prior.proposal as Stored).proposal, (prior.proposal as Stored).note]) !==
            fingerprint([proposal, note])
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
      const reserve = !direct && ['PART', 'ALL', 'UNPAID'].includes(proposal.kind);
      const baseline = {
        receipts: book.payments.map((p) => p.r.id),
        originalId: book.customer.id,
        invoiceId: book.order.invoiceId,
        orderNo: book.order.orderNo,
      };
      const row = await tx.orderRelocationRequest.create({
        data: {
          id: command.requestId,
          orderId,
          revision: command.revision,
          requesterId: user.id,
          proposal: { proposal, note, baseline },
          preview: checked.preview,
          status: direct ? 'APPLIED' : 'PENDING',
          reviewerId: direct ? user.id : null,
          decidedAt: direct ? new Date() : null,
        },
      });
      if (direct) await apply(tx, book, checked, row.id, user.id);
      else {
        if (reserve)
          await apply(
            tx,
            book,
            checked,
            row.id,
            user.id,
            proposal.kind === 'PART' && toDecimal(proposal.amount).lt(book.shares[0].due) ? 'PART' : 'FULL',
          );
        const { current } = await reviewContext(tx, user, row);
        row.proposal = { proposal, note, baseline: { ...baseline, postRevision: current.reviewRevision } };
        await tx.orderRelocationRequest.update({ where: { id: row.id }, data: { proposal: row.proposal } });
      }
      return audit(tx, row, user);
    }
    if (!prior || !approvedBy(user)) denied();
    const status = command.action === 'approve' ? 'APPLIED' : 'REJECTED';
    if (prior.status !== 'PENDING') {
      if (prior.status === status && prior.reviewerId === user.id) {
        await readBook(tx, user, orderId);
        return response(prior);
      }
      conflict();
    }
    const ctx = await reviewContext(tx, user, prior, true);
    const { current, book, move, stored } = ctx;
    if (!current.canReview) denied();
    if (
      command.reviewRevision
        ? command.reviewRevision !== current.reviewRevision
        : current.changed && (status === 'APPLIED' || current.financial)
    )
      conflict();
    if (status === 'APPLIED' ? current.hold : !current.canReject) conflict();
    const choices = command.assignments;
    if (status === 'REJECTED') {
      if (move) await reversePending(tx, ctx);
      else if (current.legacy) await decideLegacy(tx, ctx, prior, choices, true);
    } else if (move) {
      await adjustPayments(tx, ctx, choices);
      await tx.orderPaymentAttribution.updateMany({
        where: { relocationId: move.id, kind: 'EXCESS', closedAt: null },
        data: { relocationId: null },
      });
      await tx.orderRelocation.update({
        where: { id: move.id, pendingMode: move.pendingMode, revokedAt: null },
        data: { pendingMode: null },
      });
    } else if (current.legacy) {
      await decideLegacy(tx, ctx, prior, choices, false);
    } else {
      const checked = await check(tx, user, book, stored.proposal);
      if (checked.preview.amount !== (prior.preview as { amount: string }).amount) conflict();
      await apply(tx, book, checked, prior.id, user.id);
    }
    if (move || current.legacy) {
      await updateOrderBalance(orderId, tx);
      await refreshPendingPaymentNotifications(tx, [orderId], user.id);
      await refreshInvoiceNotificationsInTransaction(tx, {
        actorId: user.id,
        invoiceId: book.order.invoiceId,
      });
    }
    const reversed = status === 'REJECTED' ? move : stored.proposal.kind === 'REVOKE'
      ? book.order.relocations.find(m => m.id === (stored.proposal as { moveId: string }).moveId)
      : undefined;
    const restored = reversed
      ? addMoney(reversed.payments.filter(p => p.kind === 'INHERITED').map(p => p.amount)).minus(reversed.amount)
      : undefined;
    const after = await readBook(tx, user, orderId, false, undefined, restored);
    return audit(
      tx,
      await tx.orderRelocationRequest.update({
        where: { id: prior.id, status: 'PENDING' },
        data: { status, reviewerId: user.id, decidedAt: new Date() },
      }),
      user,
      {
        review: current,
        after: after.view.shares,
        responsibleId: ctx.owner.id,
        assignments: status === 'APPLIED' || current.legacy ? choices : {},
      },
    );
  });
}

export async function relocationInbox(user: CurrentUser) {
  const rows = await db.orderRelocationRequest.findMany({
    where: { status: 'PENDING' },
    orderBy: { createdAt: 'asc' },
  });
  const inbox = [];
  for (const row of rows) {
    try {
      const { current, stored, book } = await reviewContext(db, user, row);
      const execution =
        stored.proposal.kind === 'REVOKE' && !current.hold
          ? (await check(db, user, book, stored.proposal)).preview
          : undefined;
      const original = await db.user.findUnique({ where: { id: row.requesterId }, select: { name: true } });
      inbox.push({
        ...response(row),
        ...current,
        execution,
        requester: original?.name,
        orderId: row.orderId,
        createdAt: row.createdAt,
        note: stored.note,
      });
    } catch (e) {
      if (!isApiError(e) || ![403, 409].includes(e.status)) throw e;
    }
  }
  return inbox;
}

async function reversePending(tx: Tx, { move, book, refunds }: Review) {
  if (!move) conflict();
  const now = new Date();
  await tx.orderRelocation.update({
    where: { id: move.id, revokedAt: null, pendingMode: move.pendingMode },
    data: { revokedAt: now, pendingMode: null },
  });
  await depositRejectedPayments(tx, book, refunds, move.customerId, move.id, now);
  await tx.orderPaymentAttribution.updateMany({
    where: { relocationId: move.id, closedAt: null, kind: 'INHERITED' },
    data: { closedAt: now },
  });
}

async function parkPayment(
  tx: Tx,
  book: Book,
  p: { receiptId: string | null; allocationId?: string | null; amount: typeof zero },
  buyer: string,
) {
  if (!p.receiptId) conflict();
  // Hold allocated receipts outside all orders and funding plans until explicitly matched.
  if (p.allocationId) {
    const a = book.order.paymentAllocations.find((a) => a.id === p.allocationId);
    if (
      !a ||
      a.planId ||
      !a.amount.eq(p.amount) ||
      a.funding.receiptId !== p.receiptId ||
      (a.credit.customerId !== buyer &&
        (a.credit.sourceId ||
          a.funding.originalOrderId !== book.order.id ||
          a.credit.customerId !== a.funding.originalCustomerId))
    )
      conflict();
    await tx.prepaymentAllocation.update({
      where: { id: a.id, state: 'APPLIED' },
      data: {
        orderId: null,
        state: 'RESERVED',
        invoiceBatchId: null,
        billingGroupId: null,
        appliedAt: null,
      },
    });
  }
  await tx.orderPaymentAttribution.create({
    data: {
      orderId: book.order.id,
      receiptId: p.receiptId,
      allocationId: p.allocationId,
      customerId: buyer,
      amount: p.amount,
      kind: 'PENDING_RETURN',
    },
  });
}

// Old requests have no reserved portion or receipt baseline. Require a human decision
// for ambiguous rows, and apply only independently verifiable, still available amounts.
async function decideLegacy(
  tx: Tx,
  ctx: Review,
  row: OrderRelocationRequest,
  choices: Record<string, string>,
  reject: boolean,
) {
  const { book, stored, current: c } = ctx;
  const p = stored.proposal;
  if (p.kind !== 'ALL' && p.kind !== 'UNPAID' && p.kind !== 'PART') conflict();
  if (Object.keys(choices).some((id) => !c.entries.some((e) => e.id === id && e.editable))) conflict();
  const take = new Set<string>();
  for (const entry of c.entries) {
    if (entry.uncertain && entry.editable && !choices[entry.id])
      conflict('请逐笔确认历史付款 / Confirm each historical receipt');
    const to = choices[entry.id] || entry.defaultId;
    if (![c.targetId, c.originalId].includes(to)) conflict();
    if (to === c.targetId) take.add(entry.id);
  }
  const selected = book.payments.filter((r) => take.has(r.r.id) && r.original.gt(0));
  if (selected.length !== take.size) conflict();
  const later = new Set(c.entries.filter((e) => e.laterPayment).map((e) => e.id));
  if (reject) {
    const rows = selected
      .filter((item) => later.has(item.r.id))
      .map((item) => ({
        receiptId: item.r.id,
        allocationId: item.uses[0]?.id,
        amount: item.original,
      }));
    await depositRejectedPayments(tx, book, rows, c.targetId, null, new Date());
    return;
  }
  const paid = addMoney(selected.map((r) => r.original));
  const amount = c.full ? book.shares[0].due.plus(paid) : toDecimal(c.amount);
  if (amount.lte(0) || paid.gt(amount) || amount.minus(paid).gt(book.shares[0].due)) conflict();
  const orderId = row.orderId,
    customerId = c.targetId;
  const move = await tx.orderRelocation.create({
    data: {
      orderId,
      originalOrderId: orderId,
      originalCustomerId: book.customer.id,
      customerId,
      requestId: row.id,
      amount,
    },
  });
  for (const item of selected)
    await tx.orderPaymentAttribution.create({
      data: {
        orderId,
        customerId,
        relocationId: move.id,
        amount: item.original,
        receiptId: item.r.id,
        allocationId: later.has(item.r.id) ? item.uses[0]?.id : null,
        kind: later.has(item.r.id) ? 'LEGACY_PAYMENT' : 'INHERITED',
      },
    });
}
