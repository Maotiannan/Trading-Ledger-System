import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { DELETE, PUT } from '@/app/api/invoice/route';
import { createSessionToken, getSessionCookieName } from '@/lib/session';
import { deleteInvoiceRecord, deleteInvoiceOrder, previewInvoiceDeletion } from '@/lib/invoice-service';
import { GET as receipts } from '@/app/api/receipt/route';
import { listPrepaymentCredits, transferPrepayment } from '@/lib/prepayments/transfers';
import { saveInvoiceWithOrders } from '@/lib/invoice-write';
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
  const paid = await pay(row.orders[0], '12.34');
  const input = { requestId: randomUUID(), invoiceRevision: invoiceRevision(row), supportsReturns: true };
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
  expect(await verify({ ...input, supportsReturns: undefined })).toMatchObject({ status: 'BLOCKED', reasonCodes: ['UPGRADE_REQUIRED'] });
  request.mockResolvedValueOnce(Response.json(evidence));
  const ready = await verify(input);
  if (!('ledgerRevision' in ready)) throw Error('Preview required');
  request.mockResolvedValueOnce(Response.json({ ...evidence, deletionAuditId: 'changed' }));
  expect(await verify({ ...input, expectedRevision: ready.ledgerRevision })).toMatchObject({ status: 'BLOCKED' });
  request.mockImplementation(async () => Response.json(evidence));
  const next = { ...input, requestId: randomUUID() };
  const second = await verify(next);
  if (!('ledgerRevision' in second)) throw Error('Preview required');
  expect(second).toMatchObject({ depositReturnAmount: '0.00', unassociatedReturnAmount: '12.34' });
  const confirm = { ...next, expectedRevision: second.ledgerRevision };
  const done = await verify(confirm);
  expect(done.status).toBe('CANCELLED');
  expect(await verify(confirm)).toEqual(done);
  expect(await receiptPool(paid.id)).toBe('Un_Associated');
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

function pay(order: { id: string; orderNo: string }, usd: string, isDeposit = false) {
  return runFinancialTransaction(tx => tx.receipt.create({ data: {
    customerId, createdBy: branch.user.id, orderId: order.id, orderNo: order.orderNo, isDeposit,
    receiptNo: randomUUID(), usd, imageUrl: 'synthetic.png',
  } }));
}

async function receiptPool(id: string) {
  return (await db.receipt.findUniqueOrThrow({ where: { id }, include: { order: { include: { invoice: true } } } })).order?.invoice.invNo;
}

async function manual(name: string, lines = 1) {
  const invNo = run + name;
  return db.invoice.create({ data: { invNo, createdBy: branch.user.id, orders: {
    create: Array.from({ length: lines }, (_, i) => ({ customerId, createdBy: branch.user.id,
      orderNo: invNo.toUpperCase() + i, amount: 1200, orderBalance: 1200 })),
  } }, include: invoiceRevisionInclude });
}

function api(body: Record<string, string>, method = 'PUT', actor = branch) {
  const put = method === 'PUT';
  const req = new NextRequest('http://localhost/api/invoice' + (put ? '' : '?' + new URLSearchParams(body)), {
    method, headers: { 'Content-Type': 'application/json', cookie: getSessionCookieName() + '=' +
      createSessionToken(actor.user.id, actor.user.sessionVersion) }, body: put ? JSON.stringify(body) : undefined,
  });
  return (put ? PUT : DELETE)(req);
}

it('releases only 500 of a 3000 credit, preserving the other 1000, including concurrent replay and rollback', async () => {
  const first = await create('split');
  const second = await manual('otherBill');
  const origin = await manual('credit');
  const receipt = await pay(origin.orders[0], '3000', true);
  const funding = await db.receiptFunding.create({ data: { originalReceiptId: receipt.id, receiptId: receipt.id,
    originalOrderId: origin.orders[0].id, originalCustomerId: customerId, receiptSnapshot: {}, receivedAmount: 3000 } });
  const credit = await db.prepaymentCredit.create({ data: { fundingId: funding.id, customerId, amount: 3000 } });
  const allocations = [];
  for (const [index, order] of [first.row.orders[0], second.orders[0]].entries()) {
    await db.order.update({ where: { id: order.id }, data: { paymentAllocationMode: true, amount: 1200, orderBalance: index ? 200 : 700 } });
    allocations.push(await db.prepaymentAllocation.create({ data: { creditId: credit.id, fundingId: funding.id,
      orderId: order.id, amount: index ? 1000 : 500, state: 'APPLIED',
      ...(!index ? { invoiceBatchId: first.id, billingGroupId: first.id } : {}) } }));
  }
  const balance = async () => (await listPrepaymentCredits(branch.user)).credits.find(c => c.creditId === credit.id);
  expect(await balance()).toMatchObject({ availableAmount: '1500.00' });
  const preview = await staffCancellation('preview', first.preview, branch.session);
  expect(preview).toMatchObject({ status: 'READY', depositReturnAmount: '500.00', unassociatedReturnAmount: '0.00' });
  const commit = () => staffCancellation('commit', { ...first.preview, expectedRevision: preview.ledgerRevision }, branch.session);
  await db.$executeRawUnsafe('RENAME TABLE AuditLog TO ReturnTestAudit');
  try { await expect(commit()).rejects.toMatchObject({ code: 'P2021' }); }
  finally { await db.$executeRawUnsafe('RENAME TABLE ReturnTestAudit TO AuditLog'); }
  expect(await balance()).toMatchObject({ availableAmount: '1500.00' });
  const [a,b] = await Promise.all([commit(),commit()]);
  expect(a.status).toBe('CANCELLED');
  expect(a).toEqual(b);
  expect(await balance()).toMatchObject({ availableAmount: '2000.00', usedAmount: '1000.00' });
  expect(await db.prepaymentAllocation.findUnique({ where: { id: allocations[1].id } })).toEqual(allocations[1]);
  expect((await db.order.findUniqueOrThrow({ where: { id: second.orders[0].id } })).orderBalance.toFixed(2)).toBe('200.00');
  expect(await db.receipt.findUnique({ where: { id: receipt.id } })).toEqual(receipt);
});

it('manual API: preserves original receipts, returns to both pools and uses the deposit again after same-number reimport', async () => {
  const invoice = await manual('mixed');
  const order = invoice.orders[0];
  const deposit = await pay(order, '42.13', true);
  const ordinary = await pay(order, '51.01');
  const revision = invoiceRevision(invoice);
  const args = { invoiceId: invoice.id, action: 'previewDelete', revision };
  expect((await api(args, 'PUT', other)).status).toBe(404);
  expect((await api({ id: invoice.id, revision }, 'DELETE')).status).toBe(400);
  const result = await api(args);
  expect(result.status).toBe(200);
  const { data } = await result.json();
  expect(data).toMatchObject({ depositReturnAmount: '42.13', unassociatedReturnAmount: '51.01' });
  const commit = () => api({ id: invoice.id, revision, returnRevision: data.returnRevision }, 'DELETE');
  expect((await commit()).status).toBe(200);
  expect((await commit()).status).toBe(200);
  expect(await receiptPool(ordinary.id)).toBe('Un_Associated');
  expect(await db.receipt.findUnique({ where: { id: deposit.id } })).toMatchObject({ receiptNo: deposit.receiptNo, imageUrl: deposit.imageUrl });
  const wrong = await db.customer.create({ data: { name: run + 'wrong', mark: run + 'wrong', normalizedMark: run + 'wrong',
    orderName: run + 'wrong', ownerId: branch.user.id, createdBy: branch.user.id, phone: '', city: '' } });
  await expect(saveInvoiceWithOrders({ invNo: invoice.invNo, operationSource: 'BULK_IMPORT', currentUser: branch.user,
    createdBy: branch.user.id, orders: [{ orderNo: order.orderNo, customerId: wrong.id, customerMark: wrong.mark, amount: 1200 }] }))
    .rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await receiptPool(ordinary.id)).toBe('Un_Associated');
  const saved = await saveInvoiceWithOrders({ invNo: invoice.invNo, operationSource: 'BULK_IMPORT', currentUser: branch.user,
    createdBy: branch.user.id, orders: [{ orderNo: order.orderNo, customerId, customerMark: run, amount: 1200 }] });
  expect(saved.ok).toBe(true);
  expect(await receiptPool(ordinary.id)).toBe(invoice.invNo);
  expect(await db.order.count({ where: { orderNo: order.orderNo, canceledAt: null } })).toBe(1);
  const quote = { schemaVersion: 2, snapshot: { invoiceBatchId: run + 'new', invoiceNo: run + 'new', currency: 'USD',
    invoiceTotal: '42.13', customers: [{ billingGroupId: 'mixed', muledgerCustomerId: customerId, totalAmount: '42.13',
      goodsAmount: '42.13', adjustmentAmount: '0.00', freightAmount: '0.00',
      orderRefs: [{ sourceOrderNo: order.orderNo, displayOrderNo: order.orderNo, binding: null }] }] } };
  const preview = await previewPrepayments(quote);
  expect(preview.groups[0]).toMatchObject({ availableAmount: '42.13', additionalAmount: '42.13' });
  const held = await reservePrepayments({ ...quote, requestId: randomUUID(), mode: 'RECALCULATE', expectedRevision: preview.revision, previousPlan: null });
  expect(held.groups[0].allocations).toMatchObject([{ receiptId: deposit.id, amount: '42.13' }]);
});

it('deletes just one row with a deposit, rejects changed funds, then deletes the last row with a historical FK', async () => {
  const invoice = await manual('lines', 2);
  const [one,two] = invoice.orders;
  const args = { action: 'previewDelete', orderId: one.id, revision: invoiceRevision(invoice) };
  const preview = (await (await api(args)).json()).data;
  const deposit = await pay(one, '20.00', true);
  const remove = (returnRevision: string) => api({ ...args, action: 'deleteOrder', returnRevision });
  expect((await remove(preview.returnRevision)).status).toBe(400);
  const current = (await (await api(args)).json()).data;
  expect(current.depositReturnAmount).toBe('20.00');
  expect((await remove(current.returnRevision)).status).toBe(200);
  expect(await receiptPool(deposit.id)).toBe('DEPOSIT_POOL');
  expect(await db.order.findUnique({ where: { id: two.id } })).toEqual(two);
  await db.order.update({ where: { id: two.id }, data: { paymentAllocationMode: true } });
  const payment = await pay(two, '100.00');
  const revision = invoiceRevision({ ...invoice, orders: [two] });
  const plan = await previewInvoiceDeletion(branch.user, { orderId: two.id }, revision);
  expect(plan.depositReturnAmount).toBe('100.00');
  await deleteInvoiceOrder(branch.user, two.id, revision, plan.returnRevision);
  expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).canceledAt).not.toBeNull();
  expect(await db.prepaymentAllocation.count({ where: { orderId: two.id, state: 'RELEASED' } })).toBe(1);
  expect(await db.receipt.findUnique({ where: { id: payment.id } })).toMatchObject({ receiptNo: payment.receiptNo });
});

it('never deletes a source row locally, fences paid changes and rejects pending reviews', async () => {
  const source = await create('change');
  await expect(deleteInvoiceOrder(branch.user, source.row.orders[0].id)).rejects.toMatchObject({ status: 409 });
  const receipt = await pay(source.row.orders[0], '12.00');
  expect(await source.commit()).toMatchObject({ status: 'BLOCKED', reasonCodes: ['REVISION_CHANGED'] });
  await db.receipt.delete({ where: { id: receipt.id } });
  expect(await source.commit()).toMatchObject({ status: 'BLOCKED' });
  const local = await manual('review');
  const paid = await pay(local.orders[0], '8.00');
  const revision = invoiceRevision(local);
  const preview = await previewInvoiceDeletion(branch.user, { invoiceId: local.id }, revision);
  await db.deletionRequest.create({ data: { targetType: 'RECEIPT', targetId: paid.id, requestedBy: branch.user.id, reason: 'synthetic' } });
  await expect(deleteInvoiceRecord(branch.user, local.id, revision, preview.returnRevision)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await receiptPool(paid.id)).toBe(local.invNo);
});

it('keeps transferred entitlement with the recipient, archives only the affected line, and permits same-number re-use', async () => {
  const original = await manual('donor');
  const order = original.orders[0];
  await db.order.update({ where: { id: order.id }, data: { paymentAllocationMode: true } });
  const receipt = await pay(order, '1500.00');
  const to = await manual('recipient', 2);
  const [line, keep] = to.orders;
  const name = run + 'receiver';
  const customer = await db.customer.create({ data: { name, mark: name, normalizedMark: name, orderName: name,
    ownerId: branch.user.id, createdBy: branch.user.id, city: '', phone: '' } });
  await db.order.update({ where: { id: line.id }, data: { customerId: customer.id } });
  const credits = async () => (await listPrepaymentCredits(branch.user)).credits.filter(c => c.receiptId === receipt.id);
  const [initial] = await credits();
  expect(initial.availableAmount).toBe('300.00');
  const { transferId } = await transferPrepayment(branch.user, { requestId: randomUUID(), creditId: initial.creditId,
    expectedRevision: initial.revision, targetCustomerId: customer.id, targetBinding: { type: 'LEDGER_ORDER', id: line.id },
    amount: '200.00', reason: 'synthetic' });
  const move = await db.prepaymentTransfer.findUniqueOrThrow({ where: { id: transferId } });
  const revision = invoiceRevision(await db.invoice.findUniqueOrThrow({ where: { id: to.id }, include: invoiceRevisionInclude }));
  const preview = await previewInvoiceDeletion(branch.user, { orderId: line.id }, revision);
  expect(preview.depositReturnAmount).toBe('200.00');
  await deleteInvoiceOrder(branch.user, line.id, revision, preview.returnRevision);
  expect(await credits()).toEqual(expect.arrayContaining([
    expect.objectContaining({ creditId: move.fromCreditId, customerId, availableAmount: '100.00', usedAmount: '1200.00' }),
    expect.objectContaining({ creditId: move.toCreditId, customerId: customer.id, availableAmount: '200.00', usedAmount: '0.00' }),
  ]));
  expect(await db.prepaymentTransfer.findUnique({ where: { id: transferId } })).toEqual(move);
  expect(await db.order.findMany({ where: { invoiceId: to.id } })).toEqual([keep]);
  expect(await db.order.findUniqueOrThrow({ where: { id: line.id } })).toMatchObject({ canceledAt: expect.any(Date) });
  expect((await saveInvoiceWithOrders({ invNo: to.invNo, operationSource: 'INVOICE_WRITE', currentUser: branch.user,
    createdBy: branch.user.id, orders: [{ orderNo: line.orderNo, customerId: customer.id, customerMark: name, amount: 200 }] })).ok).toBe(true);
  expect(await db.order.findMany({ where: { orderNo: line.orderNo, canceledAt: null } })).toMatchObject([{ customerId: customer.id }]);
  expect(await db.order.findUnique({ where: { id: keep.id } })).toEqual(keep);
});

it('keeps a funded receipt readable without exposing the internal archive number or resending a notification', async () => {
  const source = await create('image', 2);
  const payment = await pay(source.row.orders[0], '50.01');
  const notification = await db.emailNotification.create({ data: { eventKey: 'PAYMENT_RECEIVED:' + payment.id,
    type: 'PAYMENT_RECEIVED', status: 'PENDING', receiptId: payment.id, customerId, currentSnapshot: {} } });
  const preview = await staffCancellation('preview', source.preview, branch.session);
  expect(preview).toMatchObject({ status: 'READY', depositReturnAmount: '50.01' });
  const body = { ...source.preview, expectedRevision: preview.ledgerRevision };
  expect(await staffCancellation('commit', body, branch.session)).toMatchObject({ status: 'CANCELLED' });
  const response = await receipts(new NextRequest('http://localhost/api/receipt?search=' + payment.receiptNo, {
    headers: { cookie: getSessionCookieName() + '=' + createSessionToken(branch.user.id, branch.user.sessionVersion) },
  }));
  const { data } = await response.json();
  expect(data).toMatchObject([{ id: payment.id, receiptNo: payment.receiptNo, invoiceCancelled: true,
    imageUrl: payment.imageUrl, order: { invoice: null } }]);
  expect(JSON.stringify(data)).not.toContain('__cancelled__');
  const notice = await db.emailNotification.findUniqueOrThrow({ where: { id: notification.id } });
  expect(notice.currentSnapshot).toMatchObject({ invoiceNo: null });
  expect(await db.emailNotification.count({ where: { receiptId: payment.id } })).toBe(1);
});

it('previews only active groups and does not move receipts on previously removed groups', async () => {
  const source = await create('removed');
  const old = await db.order.create({ data: { invoiceId: source.row.id, orderNo: run + '-removed-old', customerId,
    createdBy: branch.user.id, canceledAt: new Date(), amount: 0, paymentAllocationMode: true } });
  await db.mucontInvoiceGroup.create({ data: { invoiceBatchId: source.id, billingGroupId: 'old',
    orderId: old.id, customerId, orderRefs: [] } });
  const retained = await db.receipt.create({ data: { createdBy: branch.user.id, customerId, orderId: old.id, usd: 10 } });
  const preview = await staffCancellation('preview', source.preview, branch.session);
  expect(preview).toMatchObject({ status: 'READY', receivableAmount: '100.01' });
  expect(await staffCancellation('commit', { ...source.preview, expectedRevision: preview.ledgerRevision }, branch.session))
    .toMatchObject({ status: 'CANCELLED' });
  expect(await db.receipt.findUnique({ where: { id: retained.id } })).toEqual(retained);
  expect(await db.order.findUnique({ where: { id: old.id } })).toEqual(old);
});
