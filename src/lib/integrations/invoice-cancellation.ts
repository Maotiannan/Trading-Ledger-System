import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '@/lib/db';
import { runFinancialTransaction, type DbTransactionClient as Tx } from '@/lib/transaction';
import { recordAuditEventInTransaction } from '@/lib/audit';
import { cancelSourceNotificationsInTransaction } from '@/lib/email/email-notification-projector';
import { refreshPendingPaymentNotifications } from '@/lib/prepayments/notifications';
import { applyInvoiceReturns, planInvoiceReturns, type ReturnPlan } from '@/lib/prepayments/invoice-returns';
import type { CurrentUser } from '@/lib/request-auth';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { staffSession, StaffDenied } from '@/lib/staff/session';
import { financeScope } from '@/lib/staff/finance-scope';
import { invoiceRevision, invoiceRevisionInclude, requireWholeInvoice } from './mucont-invoice-access';
import { invoiceConflict, invoicePayloadHash, MucontInvoiceError } from './mucont-invoice-contract';
import { invoiceSourceFetch } from './mucont-invoice-upstream';
import { commitSchema, deletionEvidence, historicalSchema, previewSchema, receiptSchema, terminalKey, type Preview } from './invoice-cancellation-contract';

type Caller = { session: string | null } | { user: CurrentUser; invoiceId: string; revision: string; auditId: string; supportsReturns?: boolean };
type Action = 'preview' | 'commit' | 'receipt';
type Invoice = Prisma.InvoiceGetPayload<{ include: typeof invoiceRevisionInclude }>;
const denied = (): never => { throw new MucontInvoiceError(403, 'FORBIDDEN', 'Full invoice management permission required.'); };

async function authorize(tx: Tx, caller: Caller, actor: string, action: Action) {
  // Serialize changes to the actor and the reporting chain with the decision.
  await tx.$queryRaw`SELECT id FROM User ORDER BY id LOCK IN SHARE MODE`;
  if ('user' in caller) {
    const current = await tx.user.findUnique({ where: { id: actor },
      select: { disabledAt: true, ledgerAccess: true, role: true, level: true, sessionVersion: true } });
    if (!current?.ledgerAccess || current.disabledAt || current.role !== 'ADMIN' || ![1,2].includes(current.level)
        || current.sessionVersion !== caller.user.sessionVersion || actor !== caller.user.id) denied();
    const owners = [...(await getHierarchyScope(caller.user, tx)).ownerVisibleIds];
    return { owners, customers: owners };
  }
  const { intent } = await staffSession(tx, caller.session);
  await tx.$queryRaw`SELECT id FROM MutationIntent WHERE id = ${intent.id} LOCK IN SHARE MODE`;
  const { snapshot } = await staffSession(tx, caller.session);
  if ((action !== 'receipt' && snapshot.userId !== actor) || snapshot.role !== 'ADMIN' || ![1,2].includes(snapshot.level)
      || !['invoice.write','finance.write'].every(key => snapshot.features.includes(key))) denied();
  return financeScope(snapshot);
}

async function requireScope(tx: Tx, scope: Awaited<ReturnType<typeof authorize>>, invoice: Invoice) {
  const owner = invoice.managedById ?? invoice.createdBy;
  if (!scope.owners.includes(owner) || invoice.orders.some(row => !scope.owners.includes(row.managedById ?? row.createdBy ?? owner))) denied();
  const ids = [...new Set(invoice.orders.flatMap(row => row.customerId ? [row.customerId] : []))];
  if (!ids.length) denied();
  await tx.$queryRaw(Prisma.sql`SELECT id FROM Customer WHERE id IN (${Prisma.join(ids)}) LOCK IN SHARE MODE`);
  if (await tx.customer.count({ where: { id: { in: ids }, ownerId: { in: scope.customers } } }) !== ids.length) denied();
}

async function blocker(tx: Tx, invoice: Invoice, invoiceBatchId: string) {
  const orderIds = invoice.orders.map(row => row.id);
  const groups = await tx.mucontInvoiceGroup.findMany({ where: { invoiceBatchId } });
  if (invoice.canceledAt || !orderIds.length || groups.length !== orderIds.length ||
      invoice.orders.some(row => !groups.some(group => group.orderId === row.id && group.customerId === row.customerId))) return 'GROUP_MISMATCH';
  if (await tx.prepaymentPlan.count({ where: { invoiceBatchId, state: 'RESERVED' } })) return 'PLAN_PENDING';
  const invoiceId = invoice.id;
  await tx.$queryRaw`SELECT id FROM EmailNotification WHERE invoiceId = ${invoiceId} FOR UPDATE`;
  if (await tx.emailNotification.count({ where: { invoiceId, OR: [
    { status: { in: ['QUEUED','SENDING','DELIVERY_UNCERTAIN'] } },
    { deliveries: { some: { status: { in: ['QUEUED','SENDING','DELIVERY_UNCERTAIN'] } } } },
  ] } })) return 'TASK_PENDING';
  const events = await tx.emailNotification.findMany({ where: { invoiceId }, select: { id: true } });
  if (events.length && await tx.whatsAppDelivery.count({ where: { sourceId: { in: events.map(row => row.id) },
    status: { in: ['PENDING','QUEUED','PAUSED','SENDING','UNCERTAIN'] } } })) return 'TASK_PENDING';
  const customerIds = groups.map(g => g.customerId);
  const reminders = await tx.whatsAppDelivery.findMany({ where: {
    contact: { customerId: { in: customerIds } }, type: 'OUTSTANDING_REMINDER',
    status: { in: ['PENDING','QUEUED','PAUSED','SENDING','UNCERTAIN'] },
  }, select: { businessSnapshot: true } });
  for (const reminder of reminders) {
    const snapshot = z.object({ outstanding: z.object({ orders: z.array(z.object({ orderId: z.string() })) }) })
      .safeParse(reminder.businessSnapshot);
    if (!snapshot.success || snapshot.data.outstanding.orders.some(row => orderIds.includes(row.orderId))) return 'TASK_PENDING';
  }
  return null;
}

async function cancel(tx: Tx, invoice: Invoice, input: Preview, ledgerRevision: string, publishedNo: string, caller: Caller, returns: ReturnPlan) {
  const actorId = input.actorAccountId;
  const receiptId = terminalKey(input.invoiceBatchId);
  const ack = receiptSchema.parse({ ...input, ledgerRevision, receiptId, status: 'CANCELLED', reasonCodes: [] });
  const archiveNo = '__cancelled__' + receiptId;
  const before = { returns: returns.audit, invNo: invoice.invNo, publishedNo, orders: invoice.orders.map(row => ({
    id: row.id, amount: row.amount.toFixed(2), balance: row.orderBalance.toFixed(2), canceledAt: row.canceledAt?.toISOString() ?? null,
  })) };
  const auditId = 'user' in caller ? caller.auditId : null;
  const canceledAt = new Date();
  const touched = await applyInvoiceReturns(tx, invoice.orders, returns, actorId);
  for (const row of invoice.orders) {
    if (row.canceledAt) continue;
    if (row.billingKey) await tx.orderTracker.updateMany({
      where: { financeOrderId: row.id, normalizedOrderNo: '__billing__:' + row.billingKey },
      data: { archivedAt: canceledAt, archiveReason: 'INVOICE_CANCELED' },
    });
    await tx.orderAlias.deleteMany({ where: { orderId: row.id } });
    await tx.order.update({ where: { id: row.id }, data: { amount: 0, orderBalance: 0, canceledAt, paymentAllocationMode: true } });
  }
  await cancelSourceNotificationsInTransaction(tx, { invoiceId: invoice.id, actorId, reason: 'SOURCE_DELETED' });
  await tx.invoice.update({ where: { id: invoice.id }, data: { canceledAt, invNo: archiveNo } });
  await refreshPendingPaymentNotifications(tx, touched, actorId);
  const fingerprint = invoicePayloadHash({ ...input, expectedRevision: ledgerRevision });
  // A request cannot be re-targeted, and a batch cannot acquire a second receipt.
  await tx.mutationIntent.createMany({ data: [
    { id: receiptId, kind: 'invoice.cancel.v1', actorId, completed: true, fingerprint, result: {
      ack, before, archiveNo, auditId, invoiceRevision: invoiceRevision(invoice),
    } },
    { id: invoicePayloadHash(['invoice.cancel.request', input.requestId]), kind: 'invoice.cancel.request', actorId,
      completed: true, fingerprint, result: { receiptId } },
  ] });
  await recordAuditEventInTransaction(tx, { action: 'MUCONT_INVOICE_CANCEL', actorId, targetType: 'INVOICE',
    targetId: invoice.id, metadata: { ack, before, archiveNo, auditId } });
  return ack;
}

async function decide(action: Action, input: Preview, expected: string | undefined, caller: Caller) {
  const requestKey = invoicePayloadHash(['invoice.cancel.request', input.requestId]);
  return runFinancialTransaction(async tx => {
    const scope = await authorize(tx, caller, input.actorAccountId, action);
    const { invoiceBatchId, generationId, publicationSequence, payloadHash } = input;
    await tx.$queryRaw`SELECT invoiceBatchId FROM MucontInvoiceSource WHERE invoiceBatchId = ${invoiceBatchId} FOR UPDATE`;
    const fingerprint = invoicePayloadHash({ ...input, expectedRevision: expected });
    const prior = await tx.mutationIntent.findUnique({ where: { id: requestKey } });
    if (prior && prior.fingerprint !== fingerprint) invoiceConflict('Cancellation request ID already used.');
    const blocked = async (code: string) => {
      const result = { ...input, status: 'BLOCKED', reasonCodes: [code], ledgerRevision: action === 'commit' ? expected! : null, receiptId: null };
      // A definitive refusal may unlock the source. Fence all delayed copies of that commit.
      if (action === 'commit' && !prior) await tx.mutationIntent.create({ data: {
        id: requestKey, actorId: input.actorAccountId, kind: 'invoice.cancel.refused', fingerprint, result, completed: true,
      } });
      return result;
    };
    const source = await tx.mucontInvoiceSource.findUnique({ where: { invoiceBatchId } });
    if (!source?.invoiceId || source.invoiceBatchId !== invoiceBatchId || !source.appliedAt) {
      if (action !== 'preview') invoiceConflict('No matching applied publication.');
      return blocked('NOT_APPLIED');
    }
    const id = source.invoiceId;
    if ('user' in caller && id !== caller.invoiceId) denied();
    await tx.$queryRaw`SELECT id FROM Invoice WHERE id = ${id} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM \`Order\` WHERE invoiceId = ${id} ORDER BY id FOR UPDATE`;
    const invoice = await tx.invoice.findUniqueOrThrow({ where: { id }, include: invoiceRevisionInclude });
    await requireScope(tx, scope, invoice);
    if (prior?.kind === 'invoice.cancel.refused') {
      if (action === 'receipt') return blocked('NO_RECEIPT');
      const saved = z.object({ reasonCodes: z.tuple([z.string()]) }).parse(prior.result);
      return blocked(saved.reasonCodes[0]);
    }
    const generation = await tx.mucontInvoiceGeneration.findUnique({ where: { generationId } });
    if (!generation || generation.invoiceBatchId !== invoiceBatchId || generation.generationId !== generationId ||
        generation.publicationSequence !== publicationSequence || generation.payloadHash !== payloadHash ||
        invoicePayloadHash(generation.snapshot) !== payloadHash) invoiceConflict('Unverified publication identity.');
    if (source.generationId !== generationId || source.publicationSequence !== publicationSequence ||
        generation.result !== 'APPLIED') return blocked('PUBLICATION_MISMATCH');
    const terminal = await tx.mutationIntent.findUnique({ where: { id: terminalKey(invoiceBatchId) } });
    if (terminal) {
      const stored = z.object({ ack: receiptSchema, auditId: z.string().nullable(), invoiceRevision: z.string() }).parse(terminal.result);
      if (!invoice.canceledAt || !terminal.completed || terminal.kind !== 'invoice.cancel.v1' ||
          terminal.actorId !== input.actorAccountId || stored.ack.receiptId !== terminal.id ||
          terminal.fingerprint !== invoicePayloadHash({ ...input, expectedRevision: expected }) ||
          ('user' in caller ? caller.revision !== stored.invoiceRevision || caller.auditId !== stored.auditId : stored.auditId !== null))
        invoiceConflict('Cancellation does not match the original decision.');
      return stored.ack;
    }
    if (action === 'receipt') return blocked('NO_RECEIPT');
    if (prior) invoiceConflict('Cancellation record incomplete.');
    const revision = invoiceRevision(invoice);
    if ('user' in caller && revision !== caller.revision) return blocked('REVISION_CHANGED');
    const reason = await blocker(tx, invoice, invoiceBatchId);
    if (reason) return blocked(reason);
    const returns = await planInvoiceReturns(tx, invoice.orders, scope.owners, invoiceBatchId, scope.customers);
    if (!returns) return blocked('FUNDS_LINKED');
    const paid = returns.audit.released.length || returns.audit.moved.length;
    if (paid && 'user' in caller && !caller.supportsReturns) return blocked('UPGRADE_REQUIRED');
    const ledgerRevision = invoicePayloadHash({ input, revision, auditId: 'user' in caller ? caller.auditId : null,
      ...(paid ? { returns: returns.revision } : {}) });
    if (action === 'preview') return { ...input, status: 'READY', ledgerRevision, receiptId: null, reasonCodes: [],
      ...(paid ? returns.summary : {}), ledgerInvoiceNo: invoice.invNo, receivableAmount: invoice.orders.reduce((sum, row) =>
        row.canceledAt ? sum : sum.plus(row.amount), new Prisma.Decimal(0)).toFixed(2) };
    if (expected !== ledgerRevision) return blocked('REVISION_CHANGED');
    const original = z.object({ invoiceNo: z.string().min(1) });
    const published = z.union([original, z.object({ snapshot: original }).transform(value => value.snapshot)]).parse(generation.snapshot);
    return cancel(tx, invoice, input, ledgerRevision, published.invoiceNo, caller, returns);
  });
}

export async function staffCancellation(action: Action, body: unknown, session: string | null) {
  const parsed = (action === 'preview' ? previewSchema : commitSchema).parse(body);
  const { expectedRevision, ...input } = parsed as Preview & { expectedRevision?: string };
  try {
    return await decide(action, input, expectedRevision, { session });
  } catch (error) {
    if (error instanceof StaffDenied) denied();
    throw error;
  }
}

export async function historicalCancellation(user: CurrentUser, invoiceId: string, body: unknown) {
  const { requestId, invoiceRevision: revision, expectedRevision, supportsReturns } = historicalSchema.parse(body);
  if (![1, 2].includes(user.level) || user.role !== 'ADMIN') denied();
  const invoice = await requireWholeInvoice(user, invoiceId, false, db);
  const owners = [...(await getHierarchyScope(user)).ownerVisibleIds];
  if (!owners.includes(invoice.managedById ?? invoice.createdBy) ||
      invoice.orders.some(row => !owners.includes(row.managedById ?? row.createdBy ?? invoice.managedById ?? invoice.createdBy))) denied();
  const batch = invoice.mucontSource?.invoiceBatchId;
  if (!batch || !/^[a-zA-Z0-9_-]+$/.test(batch)) invoiceConflict('This source cannot be verified.');
  const response = await invoiceSourceFetch('/integrations/muledger/invoices/' + batch + '/deletion-evidence');
  const evidence = deletionEvidence.parse(await response.json());
  if (evidence.invoiceBatchId !== batch || evidence.sourceState !== 'DELETED' || !evidence.publication || !evidence.deletionAuditId)
    return { status: 'BLOCKED', reasonCodes: [evidence.sourceState === 'PRESENT' ? 'SOURCE_PRESENT' : 'SOURCE_UNKNOWN'] };
  return decide(expectedRevision ? 'commit' : 'preview', { ...evidence.publication, invoiceBatchId: batch,
    actorAccountId: user.id, requestId }, expectedRevision, { user, invoiceId, revision, supportsReturns, auditId: evidence.deletionAuditId });
}
