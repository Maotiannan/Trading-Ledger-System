import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { hashPassword, validateUser } from '@/lib/auth';
import { deleteManagedUser, changeCurrentUserPassword, resetManagedUserPassword } from '@/lib/auth-service';
import { createSessionToken } from '@/lib/session';
import { getCurrentUser } from '@/lib/request-auth';
import { previewAccountHandover, confirmAccountHandover, reactivateManagedUser } from '@/lib/account-handover-service';
import { getDashboardSummary } from '@/lib/dashboard-summary-service';
import { generateExcelApiToken, verifyExcelApiTokenFromHeader } from '@/lib/excel-token-service';
import { POST } from '@/app/api/auth/route';
import { GET as readMucontCustomers } from '@/app/api/integrations/mucont/v1/customers/options/route';
import { GET as readMucontCustomer } from '@/app/api/integrations/mucont/v1/customers/[customerId]/route';
import { GET as readInvoices, PUT as writeInvoice } from '@/app/api/invoice/route';
import { GET as readReceipts } from '@/app/api/receipt/route';
import { GET as readDetails } from '@/app/api/detail/route';
import { GET as readSwifts } from '@/app/api/swift/route';
import { GET as readOrders, POST as writeOrder } from '@/app/api/orders/route';
import { GET as readAgents, POST as writeAgent } from '@/app/api/agent/route';
import { verify, createHash } from 'crypto';
import { migratePassword } from '@/lib/auth';
import { applyMuContractOrderState } from '@/lib/integrations/mu-contract-order-applier';

let actor: Awaited<ReturnType<typeof db.user.create>>;
let password: string;
let serial = 0;
const label = () => `account-${Date.now()}-${++serial}`;
async function child(role: 'USER' | 'SALES' = 'USER') {
  return db.user.create({ data: { email: `${label()}@example.invalid`, password, role, level: role === 'USER' ? 4 : 3,
    parentId: actor.id, createdById: actor.id } });
}
const request = (id: string, version = 0) => new NextRequest('http://isolated.local/api/auth', { headers: { cookie: `tls_session=${createSessionToken(id, version)}` } });
const invoiceRequest = (id: string, body: object) => new NextRequest('http://isolated.local/api/invoice', {
  method: 'PUT', headers: { cookie: `tls_session=${createSessionToken(id)}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL || '');
  if (process.env.MULEDGER_RELIABILITY_ISOLATED !== 'true' || url.hostname !== '127.0.0.1' || url.pathname !== '/muledger_reliability_test') throw Error('Not an isolated test database');
  process.env.MUCONT_CUSTOMERS_READ_TOKEN = 'isolated-mucont-customers-token-1234567890';
  password = await hashPassword('OriginalPassword@2026');
  actor = await db.user.create({ data: { email: `${label()}@example.invalid`, password, role: 'ADMIN', level: 1 } });
});
afterAll(async () => { await db.$disconnect(); });

describe('Orders synchronization isolation', () => {
  const admin = () => db.user.create({ data: {
    email: `${label()}@example.invalid`, password, role: 'ADMIN', level: 2, parentId: actor.id,
  } });
  async function buyer(parentId: string, alias = label()) {
    const owner = await db.user.create({ data: {
      email: `${label()}@example.invalid`, password, role: 'SALES', level: 3, parentId,
    } });
    const mark = label();
    return db.customer.create({ data: {
      mark, normalizedMark: mark, orderName: alias, name: 'Test', phone: '', city: '',
      createdBy: actor.id, ownerId: owner.id,
      orderNames: { create: { orderName: alias, normalizedOrderName: alias, isPrimary: true } },
    } });
  }
  async function sync(actorId: string, orderNo: string, version = 1, piId = orderNo) {
    const result = await db.$transaction(tx => applyMuContractOrderState(tx, {
      actorId, cursor: String(version), state: {
        cursor: String(version), eventId: crypto.randomUUID(), eventType: 'PI_ORDER_LINKED',
        reason: 'ORDER_ASSIGNED', occurredAt: '2026-07-18T08:00:00.000Z',
        source: { system: 'MU_CONTRACT', piId, version },
        order: { orderNo, previousOrderNo: null, piCreatedAt: '2026-07-01T09:00:00.000Z', active: true, deletedAt: null },
        officialAmount: null,
      },
    }));
    return result.orderTrackerId!;
  }
  async function list(userId: string, search = '') {
    const response = await readOrders(new NextRequest('http://isolated.local/api/orders?search=' + encodeURIComponent(search), {
      headers: { cookie: `tls_session=${createSessionToken(userId)}` },
    }));
    expect(response.status).toBe(200);
    return (await response.json()).data as { id: string; sourceMatchStatus: string; isMine: boolean }[];
  }
  async function write(userId: string, orderId: string, fields: object) {
    const response = await writeOrder(new NextRequest('http://isolated.local/api/orders', {
      method: 'POST', headers: { cookie: `tls_session=${createSessionToken(userId)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ orderId, ...fields }),
    }));
    return response.status;
  }

  test('unassigned and ambiguous PIs are for the root, never every administrator or the sync runner', async () => {
    const [runner, other] = await Promise.all([admin(), admin()]);
    const prefix = label();
    const customer = await buyer(other.id, prefix);
    await buyer(runner.id, prefix);
    const conflict = await sync(runner.id, prefix + '-01');
    const unmatched = await sync(runner.id, label() + '-02');
    const rootRows = await list(actor.id);
    for (const [id, status] of [[unmatched, 'UNMATCHED'], [conflict, 'CONFLICT']]) {
      expect(rootRows.find(row => row.id === id)).toMatchObject({
        sourceMatchStatus: status, canResolveSourceCustomer: true, isMine: false,
      });
    }
    for (const user of [runner, other]) {
      expect((await list(user.id)).filter(row => [conflict, unmatched].includes(row.id))).toEqual([]);
      expect(await list(user.id, prefix)).toEqual([]);
    }
    expect(await write(actor.id, unmatched, { action: 'resolve-source-customer', customerId: customer.id })).toBe(200);
    expect((await list(other.id)).find(row => row.id === unmatched)).toMatchObject({ sourceMatchStatus: 'MATCHED' });
    expect((await list(runner.id)).some(row => row.id === unmatched)).toBe(false);
  });

  test('direct requests cannot claim, edit or archive unowned PIs or transfer them with the runner', async () => {
    const [runner, other] = await Promise.all([admin(), admin()]);
    const mine = await buyer(runner.id);
    const id = await sync(runner.id, label() + '-03');
    const before = await db.orderTracker.findUniqueOrThrow({ where: { id }, include: { externalSourceLinks: true } });
    const results = [
      await write(other.id, id, { action: 'delete' }),
      await write(runner.id, id, { action: 'update', remark: 'not permitted' }),
      await write(runner.id, id, { action: 'resolve-source-customer', customerId: mine.id }),
      await write(runner.id, id, { action: 'delete' }),
    ];
    expect(results).toEqual([404, 403, 403, 404]);
    expect((await previewAccountHandover(actor, runner.id, other.id)).counts.orderTracker).toBe(0);
    expect(await db.orderTracker.findUniqueOrThrow({ where: { id }, include: { externalSourceLinks: true } })).toEqual(before);
  });

  test('inactive PI replacement preserves automatic isolation, explicit custody and manual attachment', async () => {
    const [runner, branch] = await Promise.all([admin(), admin()]);
    const buyerB = await buyer(branch.id);
    const orderNo = label() + '-05';
    const id = await sync(runner.id, orderNo);
    expect(await write(actor.id, id, { action: 'update', remark: 'Root reviewed' })).toBe(200);
    const previous = await db.externalOrderSourceLink.update({
      where: { provider_orderTrackerId: { provider: 'MU_CONTRACT', orderTrackerId: id } },
      data: { active: false, sourceDeletedAt: new Date() },
    });
    expect(await sync(runner.id, orderNo, 1, label())).toBe(id);
    expect(await db.externalOrderSourceLink.findFirstOrThrow({ where: { orderTrackerId: id } }))
      .toMatchObject({ linkMode: 'SYNC_CREATED', humanEditedBy: actor.id, humanEditedAt: previous.humanEditedAt });
    expect(await list(runner.id, orderNo)).toEqual([]);
    await db.orderTracker.update({ where: { id }, data: { managedById: buyerB.ownerId } });
    expect(await list(branch.id, orderNo)).toMatchObject([{ id, canResolveSourceCustomer: true }]);
    expect(await write(branch.id, id, { action: 'resolve-source-customer', customerId: buyerB.id })).toBe(200);
    expect(await list(runner.id, orderNo)).toEqual([]);
    expect(await list(buyerB.ownerId, orderNo)).toMatchObject([{ id, isMine: true }]);

    const manualNo = label() + '-06';
    const manual = await db.orderTracker.create({ data: {
      orderNo: manualNo, normalizedOrderNo: manualNo, createdBy: buyerB.ownerId, customerId: buyerB.id,
    } });
    expect(await sync(runner.id, manualNo)).toBe(manual.id);
    expect(await list(branch.id, manualNo)).toMatchObject([{ id: manual.id, canEditAdminFields: true }]);
    expect(await list(buyerB.ownerId, manualNo)).toMatchObject([{ id: manual.id, isMine: true }]);
    expect(await list(runner.id, manualNo)).toEqual([]);
  });

  test('a leftover customer is not a grant for a pending or explicitly reassigned PI', async () => {
    const [runner, branch] = await Promise.all([admin(), admin()]);
    const customer = await buyer(branch.id);
    const orderNo = label() + '-07';
    const id = await sync(runner.id, orderNo);
    await db.orderTracker.update({ where: { id }, data: { customerId: customer.id } });
    expect(await list(branch.id, orderNo)).toEqual([]);
    expect(await write(branch.id, id, { action: 'delete' })).toBe(404);
    expect(await write(actor.id, id, { action: 'resolve-source-customer', customerId: customer.id })).toBe(200);
    await db.orderTracker.update({ where: { id }, data: { managedById: runner.id } });
    expect(await list(branch.id, orderNo)).toEqual([]);
    expect(await list(runner.id, orderNo)).toMatchObject([{ id, isMine: true }]);
  });

  test('manual customer access cannot grant a reserved billing tracker, even if its finance link is absent', async () => {
    const [runner, branch] = await Promise.all([admin(), admin()]);
    const customer = await buyer(branch.id);
    const prefix = label();
    const manualNo = 'xxbillingxx:' + prefix;
    for (const normalizedOrderNo of ['__billing__:' + prefix, manualNo]) {
      await db.orderTracker.create({ data: {
        orderNo: normalizedOrderNo, normalizedOrderNo, createdBy: runner.id, customerId: customer.id,
      } });
    }
    expect(await list(branch.id, prefix)).toMatchObject([{ orderNo: manualNo }]);
    expect(await list(runner.id, prefix)).toHaveLength(2);
  });

  test('a legacy replacement marked as manual cannot confer authority without a manual creation record', async () => {
    const [runner, branch] = await Promise.all([admin(), admin()]);
    const customer = await buyer(branch.id);
    const orderNo = label() + '-08';
    const id = await sync(runner.id, orderNo);
    await db.externalOrderSourceLink.update({
      where: { provider_orderTrackerId: { provider: 'MU_CONTRACT', orderTrackerId: id } },
      data: { active: false, sourceDeletedAt: new Date() },
    });
    expect(await sync(runner.id, orderNo, 1, label())).toBe(id);
    // Reproduce a takeover written by versions before 1.0.283.
    await db.externalOrderSourceLink.update({
      where: { provider_orderTrackerId: { provider: 'MU_CONTRACT', orderTrackerId: id } },
      data: { linkMode: 'MANUAL_ATTACHED' },
    });
    expect(await list(runner.id, orderNo)).toEqual([]);
    expect(await write(runner.id, id, { action: 'delete' })).toBe(404);
    expect(await write(actor.id, id, { action: 'resolve-source-customer', customerId: customer.id })).toBe(200);
    expect(await list(branch.id, orderNo)).toMatchObject([{ id, sourceMatchStatus: 'MATCHED' }]);
    expect(await list(runner.id, orderNo)).toEqual([]);
    expect((await previewAccountHandover(actor, runner.id, branch.id)).counts.orderTracker).toBe(0);
  });

  test('an independently managed V3 finance order cannot be read via an automatic tracker', async () => {
    const [runner, branch] = await Promise.all([admin(), admin()]);
    const customer = await buyer(runner.id);
    const orderNo = customer.orderName + '-09';
    const invoice = await db.invoice.create({ data: { invNo: label(), createdBy: branch.id } });
    const order = await db.order.create({ data: {
      orderNo, customerId: customer.id, invoiceId: invoice.id, createdBy: actor.id,
      managedById: branch.id, amount: 100, orderBalance: 90, billingKey: label(),
    } });
    const id = await sync(runner.id, orderNo);
    expect((await db.orderTracker.findUniqueOrThrow({ where: { id } })).financeOrderId).toBe(order.id);
    expect(await list(runner.id, orderNo)).toEqual([]);
    expect(await write(runner.id, id, { action: 'update', remark: 'no' })).toBe(403);
    expect(await write(runner.id, id, { action: 'delete' })).toBe(404);
    expect(await list(actor.id, orderNo)).toMatchObject([{ id, orderBalance: 90 }]);
  });

  test('rename tombstones are not handed over as manual orders; audited manual attachments still are', async () => {
    const [runner, branch] = await Promise.all([admin(), admin()]);
    const customer = await buyer(branch.id);
    const from = label() + '-10';
    const id = await sync(runner.id, from);
    const to = label() + '-11';
    const manual = await db.orderTracker.create({ data: {
      orderNo: to, normalizedOrderNo: to, createdBy: runner.id, customerId: customer.id,
    } });
    await db.auditLog.create({ data: {
      actorId: runner.id, targetId: manual.id, action: 'ORDER_TRACKER_CREATE', targetType: 'ORDER_TRACKER',
    } });
    expect(await sync(runner.id, to, 2, from)).toBe(manual.id);
    expect(await list(runner.id, to)).toMatchObject([{ id: manual.id, isMine: true }]);
    const preview = await previewAccountHandover(actor, runner.id, branch.id);
    expect(preview.counts.orderTracker).toBe(1);
    await confirmAccountHandover(actor, { sourceId: runner.id, recipientId: branch.id, fingerprint: preview.fingerprint, requestId: label() });
    expect(await db.orderTracker.findUniqueOrThrow({ where: { id } })).toMatchObject({
      managedById: null, createdBy: runner.id, archivedAt: expect.any(Date),
    });
    expect(await db.orderTracker.findUniqueOrThrow({ where: { id: manual.id } })).toMatchObject({
      managedById: branch.id, createdBy: runner.id,
    });
  });

  test('matched automatic PIs follow the customer branch, not the puller, even after replay and handover', async () => {
    const [runner, branch] = await Promise.all([admin(), admin()]);
    const customer = await buyer(branch.id);
    const orderNo = customer.orderName + '-04';
    const id = await sync(runner.id, orderNo);
    expect(await sync(runner.id, orderNo, 2)).toBe(id);
    expect(await list(runner.id, orderNo)).toEqual([]);
    expect(await list(branch.id, orderNo)).toMatchObject([{ id, sourceMatchStatus: 'MATCHED', isMine: false, canEditAdminFields: true }]);
    expect(await list(customer.ownerId, orderNo)).toMatchObject([{ id, isMine: true, canDelete: false }]);
    expect(await write(runner.id, id, { action: 'update', piStatus: true })).toBe(403);
    expect(await write(branch.id, id, { action: 'update', piStatus: true })).toBe(200);
    expect(await write(runner.id, id, { action: 'delete' })).toBe(404);
    const preview = await previewAccountHandover(actor, runner.id, branch.id);
    expect(preview.counts.orderTracker).toBe(0);
    await confirmAccountHandover(actor, { sourceId: runner.id, recipientId: branch.id, fingerprint: preview.fingerprint, requestId: label() });
    expect(await db.orderTracker.findUniqueOrThrow({ where: { id } })).toMatchObject({
      createdBy: runner.id, managedById: null, customerId: customer.id, piStatus: true,
    });
  });
});

test('disabling a user revokes login, cookies and personal Excel access without rewriting hierarchy or history', async () => {
  const source = await child();
  const customer = await db.customer.create({ data: { mark: label(), normalizedMark: label(), orderName: label(), name: 'Test', phone: '', city: '', createdBy: source.id, ownerId: source.id } });
  const invoice = await db.invoice.create({ data: { invNo: label(), createdBy: source.id } });
  const order = await db.order.create({ data: { invoiceId: invoice.id, orderNo: label(), amount: 100, createdBy: source.id, customerId: customer.id } });
  const token = await generateExcelApiToken(source);
  expect(await getCurrentUser(request(source.id))).not.toBeNull();
  const old = await db.user.findUniqueOrThrow({ where: { id: source.id } });
  await deleteManagedUser(actor, source.id);
  const current = await db.user.findUniqueOrThrow({ where: { id: source.id } });
  expect({ ...current, disabledAt: null, sessionVersion: 0, updatedAt: old.updatedAt }).toEqual(old);
  expect(current.disabledAt).not.toBeNull();
  expect(await getCurrentUser(request(source.id))).toBeNull();
  expect(await validateUser(source.email, 'OriginalPassword@2026')).toBeNull();
  await expect(verifyExcelApiTokenFromHeader(`Bearer ${token.token}`, null)).rejects.toMatchObject({ status: 401 });
  expect(await db.excelApiToken.count({ where: { id: token.tokenInfo.id } })).toBe(1);
  expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).createdBy).toBe(source.id);
  expect((await db.customer.findUniqueOrThrow({ where: { id: customer.id } })).ownerId).toBe(source.id);
  expect(await getCurrentUser(request(actor.id))).not.toBeNull();
  await reactivateManagedUser(actor, source.id);
  expect(await getCurrentUser(request(source.id))).toBeNull();
  expect(await getCurrentUser(request(source.id, 2))).not.toBeNull();
});

test('a password change rejects all old sessions and prevents concurrent old-password changes', async () => {
  const user = await child();
  const results = await Promise.allSettled([
    changeCurrentUserPassword(user, { oldPassword: 'OriginalPassword@2026', newPassword: 'NewPassword@2026-A' }),
    changeCurrentUserPassword(user, { oldPassword: 'OriginalPassword@2026', newPassword: 'NewPassword@2026-B' }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(await getCurrentUser(request(user.id))).toBeNull();
  expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).sessionVersion).toBe(1);
  expect(await db.auditLog.count({ where: { targetId: user.id, action: 'USER_PASSWORD_CHANGE' } })).toBe(1);
});

test('administrator password reset revokes old cookies and auth API refuses the previous cookie', async () => {
  const user = await child();
  const cookie = createSessionToken(user.id);
  await resetManagedUserPassword(actor, { userId: user.id, password: 'ResetPassword@2026' });
  const response = await POST(new NextRequest('http://isolated.local/api/auth', { method: 'POST',
    headers: { cookie: `tls_session=${cookie}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'me' }) }));
  expect(response.status).toBe(401);
});

test('handover previews and moves current custody only, is idempotent, and covers unbound business records', async () => {
  const [source, recipient] = await Promise.all([child(), child()]);
  const invoice = await db.invoice.create({ data: { invNo: label(), createdBy: source.id } });
  const order = await db.order.create({ data: { invoiceId: invoice.id, orderNo: label(), amount: 100, orderBalance: 100, createdBy: source.id } });
  const receipt = await db.receipt.create({ data: { usd: 5, orderId: order.id, createdBy: source.id } });
  const agent = await db.paymentAgent.create({ data: { companyName: label(), createdBy: source.id } });
  const detail = await db.detail.create({ data: { totalAmount: 5, agentId: agent.id, createdBy: source.id } });
  const swift = await db.swift.create({ data: { detailId: detail.id, amount: 5, createdBy: source.id } });
  const tracker = await db.orderTracker.create({ data: { orderNo: label(), normalizedOrderNo: label(), createdBy: source.id, updatedBy: source.id } });
  const asset = await db.uploadedAsset.create({ data: { path: `/upload/images/test/${label()}.png`, name: 'test.png',
    category: 'RECEIPT_DIRECT', mimeType: 'image/png', sizeBytes: 1, createdBy: source.id } });
  const customer = await db.customer.create({ data: { mark: label(), normalizedMark: label(), orderName: label(),
    name: 'Isolated handover', phone: '', city: '', createdBy: source.id, ownerId: source.id } });
  const preview = await previewAccountHandover(actor, source.id, recipient.id);
  expect(preview.counts).toEqual({ invoice: 1, order: 1, receipt: 1, detail: 1, swift: 1, orderTracker: 1, paymentAgent: 1, uploadedAsset: 1, customer: 1 });
  const input = { sourceId: source.id, recipientId: recipient.id, fingerprint: preview.fingerprint, requestId: label() };
  await confirmAccountHandover(actor, input);
  await confirmAccountHandover(actor, input);
  for (const row of await Promise.all([
    db.invoice.findUniqueOrThrow({ where: { id: invoice.id } }),
    db.order.findUniqueOrThrow({ where: { id: order.id } }),
    db.receipt.findUniqueOrThrow({ where: { id: receipt.id } }),
    db.detail.findUniqueOrThrow({ where: { id: detail.id } }),
    db.swift.findUniqueOrThrow({ where: { id: swift.id } }),
    db.orderTracker.findUniqueOrThrow({ where: { id: tracker.id } }),
    db.paymentAgent.findUniqueOrThrow({ where: { id: agent.id } }),
    db.uploadedAsset.findUniqueOrThrow({ where: { id: asset.id } }),
  ])) {
    expect(row.createdBy).toBe(source.id);
    expect(row.managedById).toBe(recipient.id);
  }
  const handedCustomer = await db.customer.findUniqueOrThrow({ where: { id: customer.id } });
  expect(handedCustomer.createdBy).toBe(source.id);
  expect(handedCustomer.ownerId).toBe(recipient.id);
  expect((await db.orderTracker.findUniqueOrThrow({ where: { id: tracker.id } })).updatedBy).toBe(source.id);
  expect((await db.user.findUniqueOrThrow({ where: { id: source.id } })).parentId).toBe(actor.id);
  expect((await db.user.findUniqueOrThrow({ where: { id: source.id } })).disabledAt).toBeNull();
  expect((await getDashboardSummary(recipient)).invoiceCount).toBe(1);
  expect((await getDashboardSummary(source)).invoiceCount).toBe(0);
  expect(await db.auditLog.count({ where: { targetId: source.id, action: 'user.business_handover' } })).toBe(1);
});

test('handover changes actual business API visibility and mutable permissions without rewriting authors', async () => {
  const [source, recipient] = await Promise.all([child('SALES'), child('SALES')]);
  const receipt = await db.receipt.create({ data: { usd: 8, createdBy: source.id } });
  const agent = await db.paymentAgent.create({ data: { companyName: label(), createdBy: source.id } });
  const detail = await db.detail.create({ data: { totalAmount: 8, agentId: agent.id, createdBy: source.id } });
  const swift = await db.swift.create({ data: { detailId: detail.id, amount: 8, createdBy: source.id } });
  const tracker = await db.orderTracker.create({ data: {
    orderNo: label(), normalizedOrderNo: label(), createdBy: source.id, updatedBy: source.id,
  } });
  const preview = await previewAccountHandover(actor, source.id, recipient.id);
  await confirmAccountHandover(actor, {
    sourceId: source.id, recipientId: recipient.id, fingerprint: preview.fingerprint, requestId: label(),
  });
  const endpoints = [
    [readReceipts, '/api/receipt', receipt.id],
    [readDetails, '/api/detail', detail.id],
    [readSwifts, '/api/swift', swift.id],
    [readOrders, '/api/orders', tracker.id],
    [readAgents, '/api/agent', agent.id],
  ] as const;
  for (const [user, canRead] of [[source, false], [recipient, true]] as const) {
    for (const [read, path, id] of endpoints) {
      const response = await read(new NextRequest(`http://isolated.local${path}`, {
        headers: { cookie: `tls_session=${createSessionToken(user.id)}` },
      }));
      expect(response.status).toBe(200);
      expect((await response.json()).data.some((row: { id: string }) => row.id === id)).toBe(canRead);
    }
    for (const [write, path, body] of [
      [writeOrder, '/api/orders', { action: 'update', orderId: tracker.id, status: 'Confirmed', remark: 'Recipient-managed' }],
      [writeAgent, '/api/agent', { action: 'update', agentId: agent.id, companyName: 'Recipient-managed agent' }],
    ] as const) {
      const response = await write(new NextRequest(`http://isolated.local${path}`, {
        method: 'POST', headers: { cookie: `tls_session=${createSessionToken(user.id)}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }));
      expect(response.status).toBe(canRead ? 200 : 403);
    }
  }
  expect(await db.orderTracker.findUniqueOrThrow({ where: { id: tracker.id } })).toMatchObject({
    status: 'Confirmed', remark: 'Recipient-managed', createdBy: source.id, managedById: recipient.id, updatedBy: recipient.id,
  });
  expect(await db.paymentAgent.findUniqueOrThrow({ where: { id: agent.id } })).toMatchObject({
    companyName: 'Recipient-managed agent', createdBy: source.id, managedById: recipient.id,
  });
});

test('legacy password migration cannot overwrite a password changed after verification', async () => {
  const user = await child();
  const legacyHash = createHash('sha256').update('OldPassword@2026salt_key_for_security').digest('hex');
  await db.user.update({ where: { id: user.id }, data: { password: legacyHash } });
  await resetManagedUserPassword(actor, { userId: user.id, password: 'ResetPassword@2026' });
  expect(await migratePassword(user.id, 'OldPassword@2026', legacyHash)).toBe(false);
  expect(await validateUser(user.email, 'ResetPassword@2026')).not.toBeNull();
  expect(await validateUser(user.email, 'OldPassword@2026')).toBeNull();
});

test('handover rejects lower privilege and unrelated recipients without changing custody', async () => {
  const source = await child('SALES');
  const lower = await child();
  const outsider = await db.user.create({ data: { email: `${label()}@example.invalid`, password, role: 'SALES', level: 3 } });
  const invoice = await db.invoice.create({ data: { invNo: label(), createdBy: source.id } });
  await expect(previewAccountHandover(actor, source.id, lower.id)).rejects.toMatchObject({ status: 403 });
  await expect(previewAccountHandover(actor, source.id, outsider.id)).rejects.toMatchObject({ status: 403 });
  await expect(previewAccountHandover(lower, source.id, actor.id)).rejects.toMatchObject({ status: 403 });
  expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).managedById).toBeNull();
});

test('changed preview or inactive recipient rejects handover with no partial ownership changes', async () => {
  const [source, recipient] = await Promise.all([child(), child()]);
  const invoice = await db.invoice.create({ data: { invNo: label(), createdBy: source.id } });
  const preview = await previewAccountHandover(actor, source.id, recipient.id);
  await db.invoice.update({ where: { id: invoice.id }, data: { invNo: label() } });
  await expect(confirmAccountHandover(actor, { sourceId: source.id, recipientId: recipient.id, fingerprint: preview.fingerprint, requestId: label() })).rejects.toMatchObject({ status: 409 });
  expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).managedById).toBeNull();
  await deleteManagedUser(actor, recipient.id);
  await expect(previewAccountHandover(actor, source.id, recipient.id)).rejects.toMatchObject({ status: 403 });
});

test('MuCont service credentials retain all-customer read access across staff disable and ownership changes', async () => {
  const user = await child();
  const mark = label();
  await db.customer.create({ data: { mark, normalizedMark: mark, orderName: mark, name: 'Test MuCont', phone: '', city: '', createdBy: user.id, ownerId: user.id } });
  await deleteManagedUser(actor, user.id);
  const response = await readMucontCustomers(new NextRequest(`http://isolated.local/api/integrations/mucont/v1/customers/options?q=${encodeURIComponent(mark)}`, {
    headers: { authorization: `Bearer ${process.env.MUCONT_CUSTOMERS_READ_TOKEN}` },
  }));
  expect(response.status).toBe(200);
  expect(JSON.stringify(await response.json())).toContain(mark);
});

test('MuCont unique-ID profile survives password reset, staff disable and independent customer handover', async () => {
  const [source, recipient] = await Promise.all([child(), child()]);
  const mark = label();
  const customer = await db.customer.create({ data: {
    mark, normalizedMark: mark, orderName: mark, name: 'Isolated stable-ID customer',
    companyName: 'Snapshot A company', companyAddress: 'Isolated address A',
    phone: '+12025550123', city: 'Conakry', consignee: 'Isolated consignee A',
    createdBy: source.id, ownerId: source.id,
  } });
  const profileUrl = `http://isolated.local/api/integrations/mucont/v1/customers/${customer.id}`;
  const readProfile = () => readMucontCustomer(new NextRequest(profileUrl, {
    headers: { authorization: `Bearer ${process.env.MUCONT_CUSTOMERS_READ_TOKEN}` },
  }), { params: Promise.resolve({ customerId: customer.id }) });
  const before = await readProfile();
  expect(before.status).toBe(200);
  const original = await before.json();
  expect(original).toMatchObject({ customerId: customer.id, completeness: 'MASTER_FULL', profile: {
    companyName: 'Snapshot A company', companyAddress: 'Isolated address A',
    phone: '+12025550123', city: 'Conakry', consignee: 'Isolated consignee A',
  } });

  await resetManagedUserPassword(actor, { userId: source.id, password: 'ResetPassword@2026' });
  await deleteManagedUser(actor, source.id);
  const preview = await previewAccountHandover(actor, source.id, recipient.id);
  await confirmAccountHandover(actor, {
    sourceId: source.id, recipientId: recipient.id, fingerprint: preview.fingerprint, requestId: label(),
  });

  const after = await readProfile();
  expect(after.status).toBe(200);
  expect(after.headers.get('cache-control')).toBe('no-store');
  const result = await after.json();
  expect(result.customerId).toBe(original.customerId);
  expect(result.profile).toEqual(original.profile);
  expect(result.completeness).toBe('MASTER_FULL');
  expect((await db.customer.findUniqueOrThrow({ where: { id: customer.id } })))
    .toMatchObject({ ownerId: recipient.id, createdBy: source.id });
  const options = await readMucontCustomers(new NextRequest(
    `http://isolated.local/api/integrations/mucont/v1/customers/options?q=${encodeURIComponent(mark)}`,
    { headers: { authorization: `Bearer ${process.env.MUCONT_CUSTOMERS_READ_TOKEN}` } },
  ));
  expect(options.status).toBe(200);
  expect((await options.json()).items).toContainEqual(expect.objectContaining({ customerId: customer.id }));
  const denied = await readMucontCustomer(new NextRequest(profileUrl, {
    headers: { cookie: `tls_session=${createSessionToken(source.id)}` },
  }), { params: Promise.resolve({ customerId: customer.id }) });
  expect(denied.status).toBe(401);
});

test('legacy invoice branch assignment after A-to-B handover moves current custody to C without changing authors', async () => {
  const admins = await Promise.all([0, 1, 2].map(() => db.user.create({ data: {
    email: `${label()}@example.invalid`, password, role: 'ADMIN', level: 2, parentId: actor.id, createdById: actor.id,
  } })));
  const [a, b, c] = admins;
  const invoice = await db.invoice.create({ data: { invNo: label(), createdBy: a.id } });
  const order = await db.order.create({ data: { invoiceId: invoice.id, orderNo: label(), amount: 100, orderBalance: 100, createdBy: a.id } });
  const preview = await previewAccountHandover(actor, a.id, b.id);
  await confirmAccountHandover(actor, { sourceId: a.id, recipientId: b.id, fingerprint: preview.fingerprint, requestId: label() });
  const response = await writeInvoice(invoiceRequest(actor.id, { action: 'assignBranchAdmin', invoiceId: invoice.id, targetAdminId: c.id }));
  expect(response.status).toBe(200);
  expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ managedById: c.id, createdBy: a.id });
  expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ managedById: c.id, createdBy: a.id });
  for (const [user, canRead] of [[b, false], [c, true]] as const) {
    const result = await readInvoices(new NextRequest(`http://isolated.local/api/invoice?search=${invoice.invNo}`, {
      headers: { cookie: `tls_session=${createSessionToken(user.id)}` },
    }));
    expect(result.status).toBe(200);
    expect((await result.json()).data.some((row: { id: string }) => row.id === invoice.id)).toBe(canRead);
    const write = await writeInvoice(invoiceRequest(user.id, { action: 'updateInvoiceDates', invoiceId: invoice.id, shipDate: '2026-11-01' }));
    expect(write.status).toBe(canRead ? 200 : 404);
  }
  const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'INVOICE_ASSIGN_BRANCH_ADMIN', targetId: invoice.id } });
  expect(audit.metadata).toMatchObject({ previousOwnerId: b.id, nextOwnerId: c.id, originalAuthorsUnchanged: true });
});

test('legacy invoice assignment rejects disabled, non-admin and unrelated recipients without partial reassignment', async () => {
  const invoice = await db.invoice.create({ data: { invNo: label(), createdBy: actor.id } });
  const disabled = await db.user.create({ data: { email: `${label()}@example.invalid`, password, role: 'ADMIN', level: 2,
    parentId: actor.id, createdById: actor.id, disabledAt: new Date() } });
  const unrelated = await db.user.create({ data: { email: `${label()}@example.invalid`, password, role: 'ADMIN', level: 2 } });
  const ordinary = await child();
  for (const recipient of [disabled, unrelated, ordinary]) {
    const response = await writeInvoice(invoiceRequest(actor.id, { action: 'assignBranchAdmin', invoiceId: invoice.id, targetAdminId: recipient.id }));
    expect(response.status).toBe(403);
  }
  expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ createdBy: actor.id, managedById: null });
  expect(await db.auditLog.count({ where: { action: 'INVOICE_ASSIGN_BRANCH_ADMIN', targetId: invoice.id } })).toBe(0);
});

test('deployment manifest requires an approved pair and a fresh digest, never a staff login', async () => {
  const branch = await db.user.create({data:{email:label()+'@example.invalid', password, role:'ADMIN',level:2,parentId:actor.id}});
  const run = (...args:string[]) => JSON.parse(execFileSync(process.execPath,['scripts/enable-cont-admins.mjs',...args], {
    env:{...process.env, STAFF_BRANCH_ADMIN_EMAIL:branch.email}, encoding:'utf8',stdio:'pipe',
  }));
  const initial = run();
  expect(()=>run('--export',initial.digest)).toThrow();
  expect(run('--apply',initial.digest).changed).toBe(2);
  expect(()=>run('--export',initial.digest)).toThrow();
  const result = run('--export',run().digest);
  const file = result.directory+'/manifest.json';
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const pem = readFileSync(result.directory+'/public.pem');
  expect(createHash('sha256').update(pem).digest('hex')).toBe(result.keySha256);
  const {payload,signature} = JSON.parse(readFileSync(file,'utf8'));
  const valid = (text:string)=>verify(null,Buffer.from(text),pem,Buffer.from(signature,'base64url'));
  expect(valid(payload)).toBe(true);
  expect(valid(payload+'x')).toBe(false);
  const data = JSON.parse(Buffer.from(payload,'base64url').toString());
  expect(data.exp-data.iat).toBe(900);
  expect(data.users).toEqual([
    {userId:actor.id,parentId:null,level:1,role:'ADMIN',contAccess:true},
    {userId:branch.id,parentId:actor.id,level:2,role:'ADMIN',contAccess:true},
  ]);
  expect(await db.auditLog.count({where:{action:'staff.bootstrap.export',targetId:branch.id}})).toBe(1);
});

test('staff credit checks live authority before write and before returning an idempotent result', async () => {
  const staff = await import('@/app/api/integrations/mucont/v1/staff/[action]/route');
  const write = await import('@/app/api/integrations/collaboration/v2/credit-records/[creditRecordId]/writeback/route');
  const {readCreditRecordV2} = await import('@/lib/integrations/collaboration-credit-v2');
  const {authorizeCode,exchangeCode} = await import('@/lib/staff/session');
  const branch = await db.user.create({data:{email:label()+'@example.invalid',password,role:'ADMIN',level:2,parentId:actor.id,contAccess:true}});
  const customer = await db.customer.create({data:{mark:label(),normalizedMark:label(),orderName:label(),name:'sample',
    phone:'000',city:'sample',ownerId:branch.id,createdBy:branch.id}});
  const config = {
    MUCONT_INVOICE_ACTOR_ID:actor.id,
    MUCONT_STAFF_SERVICE_TOKEN:'isolated-staff-service-credential-1234567890',
    COLLABORATION_CREDIT_WRITE_TOKEN:'isolated-credit-writes-credential-1234567890',
    COLLABORATION_CREDIT_WRITE_ACTOR_ID:actor.id,
  };
  const previous = Object.keys(config).map(k=>[k,process.env[k]] as const);
  Object.assign(process.env,config);
  try {
    const codeVerifier = 'x'.repeat(43);
    const code = await authorizeCode(branch.id,branch.sessionVersion,createHash('sha256').update(codeVerifier).digest('base64url'));
    const {session} = await exchangeCode({code,codeVerifier});
    const detail = async () => staff.POST(new NextRequest('http://isolated.local/api/integrations/mucont/v1/staff/customerDetail',{
      method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+config.MUCONT_STAFF_SERVICE_TOKEN,'x-staff-session':session},
      body:JSON.stringify({customerId:customer.id}),
    }),{params:Promise.resolve({action:'customerDetail'})});
    const result = await (await detail()).json();
    expect(result.customer).toMatchObject({ownerUserId:branch.id,canWriteCredit:true});
    expect(result.customer).not.toHaveProperty('ownerId');
    const invoke = (action:string,input:unknown)=>staff.POST(new NextRequest('http://isolated.local/api/integrations/mucont/v1/staff/'+action,{
      method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+config.MUCONT_STAFF_SERVICE_TOKEN,'x-staff-session':session},
      body:JSON.stringify(input),
    }),{params:Promise.resolve({action})});
    const example = (await import('../fixtures/staff-v1.json')).default.backchannel;
    await db.customerOrderName.create({data:{customerId:customer.id,orderName:'ALIAS',normalizedOrderName:'alias'}});
    expect(await (await invoke('customers',example.piOrderMatch.request)).json()).toMatchObject({match:'UNIQUE',customers:[{id:customer.id}]});
    const invoice=await db.invoice.create({data:{invNo:label(),createdBy:branch.id}});
    const order=await db.order.create({data:{orderNo:'B-001',amount:40,invoiceId:invoice.id,customerId:customer.id,createdBy:branch.id}});
    const other=await db.invoice.create({data:{invNo:label(),createdBy:actor.id}});
    const hidden=await db.order.create({data:{orderNo:order.orderNo,amount:90,invoiceId:other.id,customerId:customer.id,createdBy:actor.id}});
    const conflicts=()=>invoke('orderConflicts',example.orderConflicts.request);
    expect(await (await conflicts()).json()).toMatchObject({items:[{matches:[{orderId:order.id}]}]});
    const preview=structuredClone(example.prepaymentPreview.request);
    const group=preview.snapshot.customers[0];
    group.muledgerCustomerId=customer.id;
    group.orderRefs[0].binding.id=order.id;
    expect((await invoke('prepaymentPreview',preview)).status).toBe(200);
    group.orderRefs[0].binding.id=hidden.id;
    expect((await invoke('prepaymentPreview',preview)).status).toBe(403);
    group.orderRefs[0].binding.id=order.id;
    const source = await readCreditRecordV2(customer.id);
    const body = {requestId:label(),confirmation:'MODIFY_WRITEBACK_CONFIRM',expectedSourceVersion:source.sourceVersion,
      actor:{id:'cont-actor',name:'Synthetic'},fields:{phone:'001'}};
    const headers = {'x-staff-session':session,'x-staff-owner-id':branch.id};
    const send = (extra:Record<string,string>)=>write.POST(new NextRequest('http://isolated.local/api/integrations/collaboration/v2/credit-records/'+customer.id+'/writeback',{
      method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+config.COLLABORATION_CREDIT_WRITE_TOKEN,...extra},
      body:JSON.stringify(body),
    }),{params:Promise.resolve({creditRecordId:customer.id})});
    for (const denied of [{} as Record<string,string>,{'x-staff-session':session},{...headers,'x-staff-owner-id':actor.id}]) {
      expect((await send(denied)).status).toBe(403);
    }
    const first = await send(headers);
    expect(first.status).toBe(200);
    expect(await (await send(headers)).json()).toEqual(await first.json());
    await db.user.update({where:{id:branch.id},data:{ledgerAccess:false}});
    expect((await (await detail()).json()).customer.canWriteCredit).toBe(false);
    expect((await conflicts()).status).toBe(403);
    expect((await invoke('prepaymentPreview',preview)).status).toBe(403);
    expect((await send(headers)).status).toBe(403);
    await db.user.update({where:{id:branch.id},data:{ledgerAccess:true}});
    await db.customer.update({where:{id:customer.id},data:{ownerId:actor.id}});
    expect((await detail()).status).toBe(403);
    expect((await send(headers)).status).toBe(403);
    await db.customer.update({where:{id:customer.id},data:{ownerId:branch.id}});
    await db.user.update({where:{id:branch.id},data:{sessionVersion:{increment:1}}});
    expect((await send(headers)).status).toBe(403);
    const audits=await db.auditLog.findMany({where:{targetId:customer.id,action:'COLLABORATION_CREDIT_WRITEBACK'}});
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata).toMatchObject({staffActor:branch.id,staffOwnerUserId:branch.id});
    expect(JSON.stringify(audits)).not.toContain(session);
  } finally {
    for (const [key,value] of previous) {
      if (value===undefined) delete process.env[key]; else process.env[key]=value;
    }
  }
});

test('staff buyer fields follow customer access, independently of extended sales and finance rights', async () => {
  const staff = await import('@/app/api/integrations/mucont/v1/staff/[action]/route');
  const {authorizeCode, exchangeCode} = await import('@/lib/staff/session');
  const branch = await db.user.create({data:{email:label()+'@example.invalid',password,role:'ADMIN',level:2,parentId:actor.id,contAccess:true}});
  const employee = await db.user.create({data:{email:label()+'@example.invalid',password,role:'SALES',level:3,
    parentId:branch.id,contAccess:true,ledgerAccess:false}});
  const key=label();
  const base={name:'Contact',mark:key,normalizedMark:key,orderName:'PRIMARY',phone:'000765',city:'City',
    companyName:'  Example Buyer  ',companyAddress:'  Suite 19  ',consignee:'Other',createdBy:actor.id};
  const hidden=await db.customer.create({data:{...base,ownerId:actor.id,mark:label(),normalizedMark:label()}});
  const buyer=await db.customer.create({data:{...base,ownerId:employee.id,
    orderNames:{create:[{orderName:'ALIAS',normalizedOrderName:'alias'}]},
    consignees:{create:[{consignee:'Receiver',isPrimary:true,normalizedConsignee:'receiver',normalizedConsigneeHash:label()},
      {consignee:'OTHER',normalizedConsignee:'other',normalizedConsigneeHash:label()}]}}});
  const old=process.env.MUCONT_STAFF_SERVICE_TOKEN;
  const token='isolated-buyer-field-test-only-123456789012345';
  process.env.MUCONT_STAFF_SERVICE_TOKEN=token;
  try {
    const codeVerifier='v'.repeat(43);
    const code=await authorizeCode(employee.id,employee.sessionVersion,createHash('sha256').update(codeVerifier).digest('base64url'));
    const {session}=await exchangeCode({code,codeVerifier});
    const invoke=(action:string,input:unknown)=>staff.POST(new NextRequest('http://isolated.local/api/integrations/mucont/v1/staff/'+action,{
      method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token,'x-staff-session':session},
      body:JSON.stringify(input),
    }),{params:Promise.resolve({action})});
    const read=async ()=>(await (await invoke('customerDetail',{customerId:buyer.id})).json()).customer;
    const detail=await read();
    expect(detail).toEqual({id:buyer.id,ownerUserId:employee.id,canWriteCredit:false,destinationCountry:null,
      name:'Contact',companyName:'Example Buyer',companyAddress:'Suite 19',mark:key,phone:'000765',city:'City',
      orderName:'PRIMARY',orderNames:['PRIMARY','ALIAS'],consignee:'Receiver',consignees:['Receiver','OTHER']});
    const fixture=(await import('../fixtures/staff-v1.json')).default.backchannel.customerDetail.response.customer;
    expect(Object.keys(detail).sort()).toEqual(Object.keys(fixture).sort());
    expect((await invoke('customerDetail',{customerId:hidden.id})).status).toBe(403);
    for (const search of ['Example Buyer','ALIAS','000765','Contact',key]) {
      const page=await (await invoke('customers',{search,limit:1,view:'settings'})).json();
      expect(page).toEqual({customers:[{id:buyer.id,mark:key,name:'Contact',companyName:'Example Buyer',
        orderNames:['PRIMARY','ALIAS'],phone:'000765',companyAddress:'Suite 19'}],nextCursor:null});
    }
    expect((await (await invoke('customers',{search:'',limit:1})).json()).customers)
      .toEqual([{id:buyer.id,mark:key,name:'Contact'}]);
    expect((await (await invoke('customers',{search:'ALIAS',view:'picker'})).json()).customers)
      .toEqual([{id:buyer.id,mark:key,name:'Contact',companyName:'Example Buyer',orderNames:['PRIMARY','ALIAS']}]);
    expect((await (await invoke('customers',{customerIds:[buyer.id,hidden.id]})).json()).customers)
      .toEqual([{id:buyer.id,mark:key,name:'Contact'}]);
    const second=await db.customer.create({data:{...base,ownerId:employee.id,mark:label(),normalizedMark:label()}});
    const firstPage=await (await invoke('customers',{search:'Example Buyer',limit:1,view:'picker'})).json();
    expect(firstPage.nextCursor).toBe(firstPage.customers[0].id);
    const lastPage=await (await invoke('customers',{search:'Example Buyer',limit:1,view:'picker',cursor:firstPage.nextCursor})).json();
    expect(lastPage.nextCursor).toBeNull();
    expect([firstPage.customers[0].id,lastPage.customers[0].id].sort()).toEqual([buyer.id,second.id].sort());
    await db.customer.update({where:{id:buyer.id},data:{companyAddress:null,companyName:null,consignee:null,consignees:{deleteMany:{}}}});
    expect(await read()).toMatchObject({companyName:null,companyAddress:null,consignee:null,consignees:[]});
  } finally {
    if (old===undefined) delete process.env.MUCONT_STAFF_SERVICE_TOKEN;
    else process.env.MUCONT_STAFF_SERVICE_TOKEN=old;
  }
});

test('customer master: creator is not a grant, assignment and writes require current management', async () => {
  const { GET, POST } = await import('@/app/api/customer/route');
  const { syncCustomers } = await import('@/lib/customer-sync-service');
  const make = (parentId: string, level: number) => db.user.create({ data: {
    email: label() + '@example.invalid', password, role: level === 2 ? 'ADMIN' : 'SALES',
    parentId, level, ledgerAccess: true, contAccess: false,
  } });
  const a = await make(actor.id, 2), b = await make(actor.id, 2), sales = await make(a.id, 3);
  const prefix = label();
  const payload = (suffix: string) => ({ mark: prefix + suffix, orderName: prefix + suffix, name: 'Test', phone: '123456', city: 'Test' });
  // The bootstrap regression above revokes the root's previous session.
  const { sessionVersion } = await db.user.findUniqueOrThrow({ where: { id: actor.id }, select: { sessionVersion: true } });
  const call = (who: string, body?: object, query = '') => {
    const req = new NextRequest('http://isolated.local/api/customer?' + query, {
      method: body ? 'POST' : 'GET',
      headers: { cookie: 'tls_session=' + createSessionToken(who, who === actor.id ? sessionVersion : 0), 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return body ? POST(req) : GET(req);
  };
  const create = async (who: string, suffix: string, ownerId?: string) => {
    const result = await call(who, { action: 'create', ...payload(suffix), ownerId });
    expect(result.status).toBe(200);
    return (await result.json()).data;
  };
  const assigned = await create(a.id, 'assigned', sales.id);
  const own = await create(sales.id, 'own');
  const separate = await create(b.id, 'separate');
  expect(assigned).toMatchObject({ownerId:sales.id,createdBy:a.id});
  expect(own.ownerId).toBe(sales.id);
  expect(separate.ownerId).toBe(b.id);
  const list = async (id: string) => {
    const response = await call(id, undefined, 'search=' + prefix);
    expect(response.status).toBe(200);
    return (await response.json()).data;
  };
  expect(await list(actor.id)).toHaveLength(3);
  expect(await list(a.id)).toHaveLength(2);
  expect(await list(sales.id)).toHaveLength(2);
  expect(await list(b.id)).toEqual([expect.objectContaining({id:separate.id,canManage:true})]);
  expect((await (await call(b.id, undefined, 'action=owner-options')).json()).data).toEqual([expect.objectContaining({id:b.id})]);
  expect((await call(b.id, {action:'create', ...payload('bad'),ownerId:sales.id})).status).toBe(403);
  expect((await call(b.id, {action:'update', id:separate.id, ...payload('bad'),ownerId:sales.id})).status).toBe(403);
  expect((await call(b.id, {action:'update', id:assigned.id, ...payload('bad')})).status).toBe(404);
  expect((await call(b.id, {action:'delete',id:assigned.id})).status).toBe(404);
  expect((await call(b.id, undefined, 'action=company-files&customerId=' + assigned.id)).status).toBe(404);
  expect((await call(b.id, {action:'consignee-add',customerId:assigned.id,consignee:'Not allowed'})).status).toBe(404);
  expect((await call(a.id, {action:'update',id:assigned.id,...payload('updated')})).status).toBe(200);
  expect((await db.customer.findUniqueOrThrow({where:{id:assigned.id}})).ownerId).toBe(sales.id);
  expect((await call(a.id, {action:'delete',id:assigned.id})).status).toBe(200);
  const visible = await syncCustomers(a, {});
  expect(visible.data.deleted.some(row => row.id === assigned.id)).toBe(true);
  expect((await syncCustomers(b, {})).data.deleted.some(row => row.id === assigned.id)).toBe(false);
});
