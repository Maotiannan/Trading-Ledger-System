import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';
import { staffCancellation, historicalCancellation } from '@/lib/integrations/invoice-cancellation';
import { acceptInvoiceGeneration, invoiceRevision, invoiceRevisionInclude } from '@/lib/integrations/mucont-invoice-service';
import { invoicePayloadHash } from '@/lib/integrations/mucont-invoice-contract';
import { invoiceSourceFetch } from '@/lib/integrations/mucont-invoice-upstream';
import { runFinancialTransaction } from '@/lib/transaction';
import { issueStaffSession } from '@/lib/staff/session';
import { staffSnapshot, staffSelect } from '@/lib/staff/policy';
import { buildInvoiceVisibilityWhere } from '@/lib/resource-visibility';
import { reminderInvoiceWhere } from '@/lib/outstanding-invoice-scope';
import { previewPrepayments, reservePrepayments } from '@/lib/prepayments/service';
import { acceptPrepaymentGeneration } from '@/lib/prepayments/generation';

jest.mock('@/lib/integrations/mucont-invoice-upstream', () => ({ invoiceSourceFetch: jest.fn() }));
const request = jest.mocked(invoiceSourceFetch);
const run = 'cancel-' + Date.now();
async function admin(name: string, parentId?: string) {
  const user = await db.user.create({ data: { email: run + name + '@example.invalid', password: 'synthetic',
    role: 'ADMIN', level: parentId ? 2 : 1, parentId, contAccess: true } });
  const snapshot = staffSnapshot(await db.user.findMany({ select: staffSelect }), user.id)!;
  const { session } = await issueStaffSession(db, snapshot);
  return { user, session };
}
let root: Awaited<ReturnType<typeof admin>>;
let branch: typeof root;
let other: typeof root;
let customerId: string;
beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!);
  if (process.env.MULEDGER_RELIABILITY_ISOLATED !== 'true' || url.hostname !== '127.0.0.1'
    || url.pathname !== '/muledger_reliability_test') throw Error('Isolated database required');
  root = await admin('root');
  branch = await admin('branch', root.user.id);
  other = await admin('other', root.user.id);
  process.env.MUCONT_INVOICE_ACTOR_ID = branch.user.id;
  customerId = (await db.customer.create({ data: { name: run, mark: run, normalizedMark: run, orderName: run,
    ownerId: branch.user.id, createdBy: branch.user.id, city: '', phone: '' } })).id;
});
afterAll(() => db.$disconnect());

async function create(suffix: string, version = 1) {
  const id = run + suffix;
  const ref = { sourceOrderNo: id, displayOrderNo: id };
  const group = { billingGroupId: id, muledgerCustomerId: customerId, goodsAmount: '100.01',
    adjustmentAmount: '0.00', freightAmount: '0.00', totalAmount: '100.01' };
  const invoice = { invoiceBatchId: id, invoiceNo: id, currency: 'USD', invoiceTotal: '100.01' };
  const customerSnapshot = { name: run, mark: run, phone: null, city: null };
  const common = { generationId: id, publicationSequence: 5, source: 'MUCONT', generatedAt: new Date().toISOString(), documentVersion: 4 };
  const payload = { ...common, schemaVersion: 1, ...invoice, customers: [{ ...group, customerSnapshot, orderRefs: [ref] }] };
  const snapshot = { ...invoice, customers: [{ ...group, orderRefs: [{ ...ref, binding: null }] }] };
  const quote = { schemaVersion: 2, snapshot };
  if (version === 1) await acceptInvoiceGeneration(payload);
  else {
    const plan = await previewPrepayments(quote);
    const reserved = await reservePrepayments({ ...quote, requestId: id, mode: 'RECALCULATE',
      expectedRevision: plan.revision, previousPlan: null });
    await acceptPrepaymentGeneration({ ...common, schemaVersion: 2, snapshot: reserved.snapshot, plan: reserved.plan,
      customerSnapshots: [{ billingGroupId: id, customerSnapshot }] });
  }
  const generation = await db.mucontInvoiceGeneration.findUniqueOrThrow({ where: { generationId: id } });
  const row = await db.invoice.findUniqueOrThrow({ where: { invNo: id }, include: invoiceRevisionInclude });
  const preview = { requestId: randomUUID(), actorAccountId: branch.user.id, invoiceBatchId: id,
    publicationSequence: 5, generationId: id, payloadHash: generation.payloadHash };
  const ready = await staffCancellation('preview', preview, branch.session);
  expect(ready).toMatchObject({ status: 'READY', ledgerInvoiceNo: id, receivableAmount: '100.01' });
  const body = { ...preview, expectedRevision: ready.ledgerRevision };
  const commit = () => staffCancellation('commit', body, branch.session);
  const receive = () => runFinancialTransaction(tx => tx.receipt.create({ data: { orderId: row.orders[0].id, orderNo: id,
    customerId, createdBy: branch.user.id, status: 'SIGNING_PENDING', usd: 1 } }));
  return { id, row, payload, preview, body, commit, receive, quote };
}

it('survives a lost response and disabled operator without impersonation; a new batch can reuse the number', async () => {
  const { id, payload, preview, body, commit, row, receive } = await create('reopen');
  expect(invoicePayloadHash(payload)).toBe(preview.payloadHash);
  await expect(staffCancellation('receipt', body, root.session)).resolves.toMatchObject({ status: 'BLOCKED', ledgerRevision: null });
  await expect(staffCancellation('commit', body, root.session)).rejects.toMatchObject({ status: 403 });
  await expect(staffCancellation('preview', { ...preview, actorAccountId: other.user.id }, other.session)).rejects.toMatchObject({ status: 403 });
  const [result, retry] = await Promise.all([commit(), commit()]);
  expect(result).toEqual(retry);
  expect(result).toMatchObject({ status: 'CANCELLED', receiptId: expect.any(String), ledgerRevision: body.expectedRevision });
  expect(await commit()).toEqual(result);
  await db.user.update({ where: { id: branch.user.id }, data: { disabledAt: new Date() } });
  try {
    await expect(commit()).rejects.toMatchObject({ status: 403 });
    await expect(staffCancellation('receipt', body, other.session)).rejects.toMatchObject({ status: 403 });
    expect(await staffCancellation('receipt', body, root.session)).toEqual(result);
    await expect(staffCancellation('receipt', { ...body, actorAccountId: root.user.id }, root.session)).rejects.toMatchObject({ status: 409 });
  } finally { await db.user.update({ where: { id: branch.user.id }, data: { disabledAt: null } }); }
  expect(await db.auditLog.count({ where: { action: 'MUCONT_INVOICE_CANCEL', targetId: row.id } })).toBe(1);
  expect(await db.invoice.count({ where: { id: row.id, ...buildInvoiceVisibilityWhere([branch.user.id]) } })).toBe(0);
  expect(await db.invoice.count({ where: { id: row.id, ...reminderInvoiceWhere([customerId]) } })).toBe(0);
  await expect(receive()).rejects.toMatchObject({ status: 409 });
  await expect(acceptInvoiceGeneration(payload)).rejects.toMatchObject({ status: 409 });
  await expect(acceptInvoiceGeneration({ ...payload, generationId: id + '-late', publicationSequence: 6 })).rejects.toMatchObject({ status: 409 });
  await expect(acceptInvoiceGeneration(payload, { requestId: randomUUID(), user: branch.user,
    expectedRevision: invoiceRevision(row), invoiceId: row.id })).rejects.toMatchObject({ status: 409 });
  await acceptInvoiceGeneration({ ...payload, generationId: id + '-new', invoiceBatchId: id + '-new' });
  expect((await db.invoice.findUniqueOrThrow({ where: { invNo: id } })).id).not.toBe(row.id);
  expect(await commit()).toEqual(result);
});

it('fences both queued commits when a payment wins, even after the blocker disappears', async () => {
  const { row, body, receive, commit } = await create('refuse');
  const pending = await receive();
  const [a,b] = await Promise.all([commit(),commit()]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({ status: 'BLOCKED', ledgerRevision: body.expectedRevision, reasonCodes: ['FUNDS_LINKED'] });
  await db.receipt.delete({ where: { id: pending.id } });
  expect(await commit()).toEqual(a);
  expect((await db.invoice.findUniqueOrThrow({ where: { id: row.id } })).canceledAt).toBeNull();
});

it('serializes simultaneous payment and cancellation', async () => {
  const { row, receive, commit } = await create('race');
  const [payment, decision] = await Promise.allSettled([receive(), commit()]);
  expect(decision.status).toBe('fulfilled');
  if (decision.status === 'fulfilled') expect(decision.value.status).toBe(payment.status === 'fulfilled' ? 'BLOCKED' : 'CANCELLED');
  const count = await db.receipt.count({ where: { orderId: row.orders[0].id } });
  expect(count).toBe(payment.status === 'fulfilled' ? 1 : 0);
});

it('checks deletion evidence twice and binds the local number and amount', async () => {
  const { id, row, preview } = await create('history');
  const input = { requestId: randomUUID(), invoiceRevision: invoiceRevision(row) };
  const verify = (body: unknown) => historicalCancellation(branch.user, row.id, body);
  const publication = { generationId: id, publicationSequence: 5, payloadHash: preview.payloadHash };
  const evidence = { invoiceBatchId: id, publication, deletionAuditId: 'audit', sourceState: 'DELETED' };
  request.mockRejectedValueOnce(Error('404'));
  await expect(verify(input)).rejects.toThrow('404');
  for (const sourceState of ['UNKNOWN','PRESENT']) {
    request.mockResolvedValueOnce(Response.json({ ...evidence, sourceState }));
    expect(await verify(input)).toMatchObject({ status: 'BLOCKED' });
  }
  request.mockResolvedValueOnce(Response.json(evidence));
  const ready = await verify(input);
  if (!('ledgerRevision' in ready)) throw Error('Preview required');
  request.mockResolvedValueOnce(Response.json({ ...evidence, deletionAuditId: 'changed' }));
  expect(await verify({ ...input, expectedRevision: ready.ledgerRevision })).toMatchObject({ status: 'BLOCKED' });
  request.mockImplementation(async () => Response.json(evidence));
  const next = { ...input, requestId: randomUUID() };
  const second = await verify(next);
  if (!('ledgerRevision' in second)) throw Error('Preview required');
  const confirm = { ...next, expectedRevision: second.ledgerRevision };
  const done = await verify(confirm);
  expect(done.status).toBe('CANCELLED');
  expect(await verify(confirm)).toEqual(done);
});

it('validates a real applied V2 plan without funds and prevents late re-reservation', async () => {
  const { commit, quote } = await create('v2', 2);
  expect(await commit()).toMatchObject({ status: 'CANCELLED' });
  await expect(previewPrepayments(quote)).rejects.toThrow(/cancelled/);
});

it('refuses changed local bill on confirmation and rejects a changed commit', async () => {
  const { id, row, commit, body } = await create('price');
  await db.invoice.update({ where: { id: row.id }, data: { invNo: id + '-renamed' } });
  expect(await commit()).toMatchObject({ status: 'BLOCKED', reasonCodes: ['REVISION_CHANGED'] });
  await expect(staffCancellation('commit', { ...body, expectedRevision: 'a'.repeat(64) }, branch.session)).rejects.toMatchObject({ status: 409 });
});

it('blocks a frozen plan and preserves the invoice on transactional audit failure', async () => {
  const { row, quote, preview, commit } = await create('plan');
  const current = await previewPrepayments(quote);
  const frozen = await reservePrepayments({ ...quote, requestId: randomUUID(), mode: 'RECALCULATE',
    expectedRevision: current.revision, previousPlan: null });
  expect(await staffCancellation('preview', preview, branch.session)).toMatchObject({ status: 'BLOCKED', reasonCodes: ['PLAN_PENDING'] });
  await db.prepaymentPlan.update({ where: { id: frozen.plan.planId }, data: { state: 'RELEASED' } });
  const event = await db.emailNotification.create({ data: { eventKey: row.id, type: 'SHIPMENT', status: 'SENDING',
    invoiceId: row.id, customerId, currentSnapshot: {} } });
  expect(await staffCancellation('preview', preview, branch.session)).toMatchObject({ status: 'BLOCKED', reasonCodes: ['TASK_PENDING'] });
  await db.emailNotification.update({ where: { id: event.id }, data: { status: 'PENDING' } });
  await db.$executeRawUnsafe('RENAME TABLE AuditLog TO CancellationTestUnavailableAudit');
  try { await expect(commit()).rejects.toMatchObject({ code: 'P2021' }); }
  finally { await db.$executeRawUnsafe('RENAME TABLE CancellationTestUnavailableAudit TO AuditLog'); }
  expect((await db.invoice.findUniqueOrThrow({ where: { id: row.id } })).canceledAt).toBeNull();
  expect((await db.order.findUniqueOrThrow({ where: { id: row.orders[0].id } })).amount.toFixed(2)).toBe('100.01');
  expect((await db.emailNotification.findUniqueOrThrow({ where: { id: event.id } })).status).toBe('PENDING');
  expect(await commit()).toMatchObject({ status: 'CANCELLED' });
  expect((await db.emailNotification.findUniqueOrThrow({ where: { id: event.id } })).status).toBe('CANCELLED');
});

it('does not give a limited branch the whole shared invoice or touch another owner’s deposit', async () => {
  const id = run + 'shared';
  const original = await db.invoice.create({ data: { invNo: id + 'deposit', createdBy: other.user.id } });
  const deposit = await db.order.create({ data: { invoiceId: original.id, amount: 0, orderNo: id, createdBy: other.user.id } });
  const paid = await db.receipt.create({ data: { orderId: deposit.id, orderNo: id, createdBy: other.user.id, usd: 90, isDeposit: true } });
  const second = await db.customer.create({ data: { name: id, mark: id, normalizedMark: id, orderName: id, phone: '', city: '',
    createdBy: root.user.id, ownerId: root.user.id } });
  const customers = [branch.user, root.user].map((owner,i) => ({
    billingGroupId: id + i, receivableOwnerUserId: owner.id, muledgerCustomerId: i ? second.id : customerId,
    goodsAmount: '50.00', freightAmount: '10.00', adjustmentAmount: '0.00', totalAmount: '60.00',
    orderRefs: [{ sourceOrderNo: id, displayOrderNo: id, goodsAmount: '50.00', portionId: randomUUID(),
      binding: { type: 'MUCONT_SHARED_ALLOCATION', id: randomUUID() },
      sharedSource: { sourceOwnerUserId: other.user.id, worklistRowId: randomUUID(), prepaymentPolicy: 'EXCLUDE_SOURCE' } }],
  }));
  const snapshot = { customers, currency: 'USD', invoiceNo: id, invoiceBatchId: id, invoiceTotal: '120.00' };
  const input = { schemaVersion: 3, snapshot };
  process.env.MUCONT_INVOICE_ACTOR_ID = root.user.id;
  try {
    const quote = await previewPrepayments(input,3);
    const plan = await reservePrepayments({ ...input, requestId: randomUUID(), mode: 'RECALCULATE',
      expectedRevision: quote.revision, previousPlan: null },3);
    const generation = { ...input, source: 'MUCONT', generationId: id, documentVersion: 1, publicationSequence: 1,
      generatedAt: new Date().toISOString(), plan: plan.plan, customerSnapshots: customers.map(g => ({
        billingGroupId: g.billingGroupId, customerSnapshot: { name: 'Synthetic', mark: 'Synthetic', phone: null, city: null },
      })) };
    await acceptPrepaymentGeneration(generation,undefined,undefined,3);
    const preview = { requestId: randomUUID(), actorAccountId: root.user.id, invoiceBatchId: id,
      publicationSequence: 1, generationId: id, payloadHash: invoicePayloadHash(generation) };
    await expect(staffCancellation('preview', { ...preview, actorAccountId: branch.user.id }, branch.session)).rejects.toMatchObject({ status: 403 });
    const ready = await staffCancellation('preview', preview, root.session);
    expect(ready).toMatchObject({ status: 'READY', receivableAmount: '120.00' });
    const result = await staffCancellation('commit', { ...preview, expectedRevision: ready.ledgerRevision }, root.session);
    expect(result.status).toBe('CANCELLED');
    expect(await db.orderTracker.count({ where: { orderNo: id, archivedAt: { not: null } } })).toBe(2);
    expect((await db.receipt.findUniqueOrThrow({ where: { id: paid.id } })).usd.toFixed(2)).toBe('90.00');
    expect(await db.receiptFunding.count({ where: { receiptId: paid.id } })).toBe(0);
    await expect(acceptPrepaymentGeneration(generation,undefined,undefined,3)).rejects.toMatchObject({ status: 409 });
  } finally { process.env.MUCONT_INVOICE_ACTOR_ID = branch.user.id; }
});
