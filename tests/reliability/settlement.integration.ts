import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { listOrderTrackers } from '@/lib/order-tracker-service';
import {
  changeSigningBuyer,
  createReceiptGeneratorSession,
  finalizeReceiptGeneratorSession,
} from '@/lib/receipt-generator-service';
import {
  getReceiptGeneratorSession,
  lookupReceiptGeneratorOrderContext,
} from '@/lib/receipt-generator-read-service';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { db } from '@/lib/db';
import { runFinancialTransaction } from '@/lib/transaction';
import { updateOrderBalance } from '@/lib/order-balance-service';
import { getSettlementSettings, changeSettlementSettings } from '@/lib/settlement/settings';
import { applyAdjustments, planAdjustments, summarize } from '@/lib/settlement/reconcile';
import { loadDepositPool } from '@/lib/prepayments/pool-read-service';
import {
  listPrepaymentCredits,
  transferPrepayment,
  reversePrepaymentTransfer,
} from '@/lib/prepayments/transfers';
import { previewPrepayments, reservePrepayments, releasePrepaymentPlan } from '@/lib/prepayments/service';
import { acceptPrepaymentGeneration } from '@/lib/prepayments/generation';
import { listSignedBalanceTransferSources } from '@/lib/signed-balance-transfer';
import { readBook } from '@/lib/relocation/book';
import { decideRelocation, relocationInbox } from '@/lib/relocation/service';
import { bindBuyer } from '@/lib/relocation/collection';
import { listInvoiceRecords } from '@/lib/invoice-read-service';
import { saveInvoiceWithOrders } from '@/lib/invoice-write';
import { addInvoiceOrder } from '@/lib/invoice-service';
import { isActivePoolRow } from '@/lib/prepayments/pool-types';
import { paymentTimeline, timelineSelect } from '@/lib/settlement/history';
import { signingQuotes } from '@/lib/settlement/quote';
import type { CurrentUser } from '@/lib/request-auth';
import type { Customer, Order, ReceiptStatus } from '@prisma/client';

const run = 'TOL' + Date.now();
const staff = (level: number, parentId?: string) =>
  db.user.create({
    data: {
      email: randomUUID() + '@example.invalid',
      name: randomUUID(),
      password: 'test-only',
      role: level <= 2 ? 'ADMIN' : level === 3 ? 'SALES' : 'USER',
      level,
      parentId,
    },
  });
let root: CurrentUser, branch: CurrentUser, sibling: CurrentUser, sales: CurrentUser, worker: CurrentUser;
let a: Customer, b: Customer, c: Customer;
beforeAll(async () => {
  const target = new URL(process.env.DATABASE_URL!);
  if (
    process.env.MULEDGER_RELIABILITY_ISOLATED !== 'true' ||
    target.hostname !== '127.0.0.1' ||
    target.pathname !== '/muledger_reliability_test'
  )
    throw Error('isolated only');
  await db.prepaymentMutex.upsert({ where: { id: 'ledger' }, create: { id: 'ledger' }, update: {} });
  root = await staff(1);
  branch = await staff(2, root.id);
  sibling = await staff(2, root.id);
  sales = await staff(3, branch.id);
  worker = await staff(4, sales.id);
  const customer = (name: string, ownerId: string) =>
    db.customer.create({
      data: {
        name,
        mark: name,
        normalizedMark: name,
        orderName: name,
        phone: '',
        city: '',
        ownerId,
        createdBy: root.id,
      },
    });
  a = await customer(run + 'A', worker.id);
  b = await customer(run + 'B', sibling.id);
  c = await customer(run + 'C', worker.id);
});
afterAll(() => db.$disconnect());

async function createOrder(amount: number, customer = a, allocated = false, creator = root) {
  const no = run + randomUUID();
  const invoice = await db.invoice.create({ data: { invNo: no, createdBy: creator.id } });
  return db.order.create({
    data: {
      orderNo: no,
      amount,
      orderBalance: amount,
      invoiceId: invoice.id,
      customerId: customer.id,
      customerMark: customer.mark,
      createdBy: creator.id,
      paymentAllocationMode: allocated,
    },
  });
}
async function pay(o: Order, usd: number, customer = a, status: ReceiptStatus = 'SR_Received') {
  return runFinancialTransaction(async (tx) => {
    await bindBuyer(tx, root, o.id, customer.id);
    const r = await tx.receipt.create({
      data: {
        receiptNo: randomUUID(),
        orderId: o.id,
        orderNo: o.orderNo,
        customerId: customer.id,
        usd,
        createdBy: o.createdBy ?? root.id,
        status,
      },
    });
    await updateOrderBalance(o.id, tx);
    return r;
  });
}
const active = (o: Order) => db.settlementAdjustment.findMany({ where: { orderId: o.id, reversedAt: null } });
async function move(o: Order, proposal: object, actor = root) {
  const request = { orderId: o.id, proposal };
  const pre = await decideRelocation(actor, { ...request, action: 'preview' });
  if (!('revision' in pre)) throw Error('missing preview');
  const requestId = randomUUID();
  await decideRelocation(actor, { ...request, action: 'submit', requestId, revision: pre.revision });
  return requestId;
}
const preview = (actor: CurrentUser, branchId: string | null, minimum: number, maximum: number) =>
  changeSettlementSettings(actor, { action: 'settlement-preview', branchId, minimum, maximum });
async function save(actor: CurrentUser, branchId: string | null, minimum: number, maximum: number) {
  const { revision } = await preview(actor, branchId, minimum, maximum);
  return changeSettlementSettings(actor, { action: 'settlement-save', revision, branchId, minimum, maximum });
}

test('only branch admins and root can preview/save; inheritance and reset are explicit', async () => {
  for (const u of [sales, worker, sibling])
    await expect(preview(u, branch.id, -1, 10)).rejects.toMatchObject({ status: 403 });
  await expect(preview(branch, null, -1, 10)).rejects.toMatchObject({ status: 403 });
  await expect(preview({ ...branch, sessionVersion: 99 }, branch.id, -1, 10)).rejects.toMatchObject({
    status: 403,
  });
  for (const pair of [
    [-41, 1],
    [-1, 40.01],
    [1, 3],
    [-3, -1],
    [-0.001, 1],
  ])
    await expect(preview(root, null, pair[0], pair[1])).rejects.toMatchObject({ status: 400 });
  await save(root, branch.id, -10, 1);
  await save(branch, branch.id, -1, 10);
  expect(await getSettlementSettings(worker)).toMatchObject({
    canEdit: false,
    history: [],
    rows: [{ limits: { minimum: -1, maximum: 10 } }],
  });
  expect((await getSettlementSettings(sibling)).history).toHaveLength(0);
  const req = { reset: true, branchId: branch.id };
  const { revision } = await changeSettlementSettings(branch, { ...req, action: 'settlement-preview' });
  await changeSettlementSettings(branch, { ...req, action: 'settlement-save', revision });
  expect((await getSettlementSettings(sales)).rows[0]).toMatchObject({
    inherited: true,
    limits: { minimum: -5, maximum: 5 },
  });
  expect((await getSettlementSettings(branch)).history).toHaveLength(3);
});

test('inclusive signed tolerance, no unearned settlement and no spending a settled surplus', async () => {
  const tiny = await createOrder(4);
  await runFinancialTransaction((tx) => tx.order.update({ where: { id: tiny.id }, data: { amount: 3 } }));
  expect(await active(tiny)).toHaveLength(0);
  for (const value of [94.99, 95, 99.32, 100, 100.68, 105, 105.01]) {
    const o = await createOrder(100);
    const receipt = await pay(o, value);
    const rows = await active(o);
    const settled = value >= 95 && value <= 105;
    expect(rows).toHaveLength(settled && value !== 100 ? 1 : 0);
    if (rows.length) expect(rows[0].receiptId).toBe(receipt.id);
    expect(Number((await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } })).usd)).toBe(value);
    const list = await listInvoiceRecords(root, o.orderNo);
    expect(list.data[0].orders[0].orderBalance).toBeCloseTo(settled ? 0 : 100 - value);
    if (value > 100)
      expect((await listSignedBalanceTransferSources(root, o.id)).available).toBe(settled ? '0.00' : '5.01');
  }
});

test('policy edits and owner changes do not reopen; payment changes reverse the original delta', async () => {
  await save(branch, branch.id, -10, 1);
  const o = await createOrder(100);
  const receipt = await pay(o, 108);
  const [initial] = await active(o);
  expect(initial.minimum.toNumber()).toBe(-10);
  await save(root, branch.id, -1, 10);
  await runFinancialTransaction((tx) =>
    tx.customer.update({ where: { id: a.id }, data: { ownerId: sibling.id } }),
  );
  expect((await active(o))[0].id).toBe(initial.id);
  await runFinancialTransaction((tx) =>
    tx.customer.update({ where: { id: a.id }, data: { ownerId: worker.id } }),
  );
  await runFinancialTransaction((tx) => tx.receipt.update({ where: { id: receipt.id }, data: { usd: 107 } }));
  expect(await active(o)).toHaveLength(0);
  expect(
    (await db.settlementAdjustment.findUniqueOrThrow({ where: { id: initial.id } })).reversedAt,
  ).toBeTruthy();
  await runFinancialTransaction((tx) => tx.order.update({ where: { id: o.id }, data: { amount: 115 } }));
  expect((await active(o))[0].amount.toNumber()).toBe(8);
  await runFinancialTransaction((tx) => tx.receipt.delete({ where: { id: receipt.id } }));
  expect(await active(o)).toHaveLength(0);
});

test('new receipts invalidate preview; no partial writes, duplicate adjustment or false release', async () => {
  await save(branch, branch.id, 0, 0);
  const o = await createOrder(100);
  await pay(o, 98);
  const old = await preview(branch, branch.id, -5, 5);
  await pay(o, 1);
  await expect(
    changeSettlementSettings(branch, {
      action: 'settlement-save',
      branchId: branch.id,
      minimum: -5,
      maximum: 5,
      revision: old.revision,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(await active(o)).toHaveLength(0);
  const fresh = await preview(branch, branch.id, -5, 5);
  const attempt = () =>
    changeSettlementSettings(branch, {
      action: 'settlement-save',
      branchId: branch.id,
      minimum: -5,
      maximum: 5,
      revision: fresh.revision,
    });
  expect(
    (await Promise.allSettled([attempt(), attempt()])).filter((r) => r.status === 'fulfilled'),
  ).toHaveLength(1);
  expect(await active(o)).toHaveLength(1);
  const second = await createOrder(100);
  await Promise.all([pay(second, 60), pay(second, 39.5)]);
  expect(await active(second)).toHaveLength(1);
});

test('partial allocation residual is no longer available; releasing it and a genuine new deposit preserve cash', async () => {
  const o = await createOrder(100, a, true);
  const r = await pay(o, 100.6);
  const credit = (await listPrepaymentCredits(root)).credits.find((c) => c.receiptId === r.id)!;
  expect(credit).toMatchObject({
    amount: '100.60',
    availableAmount: '0.00',
    usedAmount: '100.00',
    roundingAmount: '0.60',
  });
  expect(
    paymentTimeline(await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect })).get(
      r.id,
    ),
  ).toMatchObject({ type: 'Full payment', balanceAfter: 0, roundingAdjustment: -0.6 });
  const row = (await loadDepositPool(root, [worker.id, root.id])).rows.find(
    (c) => c.creditId === credit.creditId,
  )!;
  expect(isActivePoolRow(row)).toBe(false);
  await expect(
    transferPrepayment(root, {
      requestId: randomUUID(),
      creditId: credit.creditId,
      expectedRevision: credit.revision,
      amount: '0.60',
      targetCustomerId: b.id,
      targetBinding: { type: 'LEDGER_ORDER', id: o.id },
      reason: 'test-only',
    }),
  ).rejects.toThrow('Only unused');
  await runFinancialTransaction((tx) =>
    tx.prepaymentAllocation.updateMany({
      where: { orderId: o.id },
      data: { state: 'RELEASED', releasedAt: new Date() },
    }),
  );
  expect(
    (await listPrepaymentCredits(root)).credits.find((c) => c.creditId === credit.creditId)?.availableAmount,
  ).toBe('100.60');
  const invoice = await db.invoice.upsert({
    where: { invNo: 'DEPOSIT_POOL' },
    create: { invNo: 'DEPOSIT_POOL', createdBy: root.id },
    update: {},
  });
  const small = await db.order.create({
    data: { orderNo: randomUUID(), amount: 0, invoiceId: invoice.id, createdBy: root.id, customerId: a.id },
  });
  await pay(small, 3);
  expect(
    (await loadDepositPool(root, [worker.id, root.id])).rows.find((p) => p.orderId === small.id)
      ?.availableAmount,
  ).toBe('3.00');
});

test('an overpayment outside the limit is kept in full, even if the applied share was capped', async () => {
  await save(branch, branch.id, -5, 5);
  const o = await createOrder(100, a, true);
  const r = await pay(o, 105.01);
  expect(
    paymentTimeline(await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect })).get(
      r.id,
    ),
  ).toMatchObject({ type: 'Initial', balanceAfter: -5.01, roundingAdjustment: 0 });
  expect((await listPrepaymentCredits(root)).credits.find((c) => c.receiptId === r.id)?.availableAmount).toBe(
    '5.01',
  );
});

test('a visible stable tracker link uses live paid and adjusted values, never the display number', async () => {
  const o = await createOrder(100);
  const tracker = await db.orderTracker.create({
    data: {
      orderNo: o.orderNo,
      normalizedOrderNo: o.orderNo.toLowerCase(),
      createdBy: root.id,
      customerId: a.id,
      orderBalance: 100,
      financeOrderId: o.id,
    },
  });
  await pay(o, 99.65);
  const find = async (actor: CurrentUser) =>
    (await listOrderTrackers(actor, { search: o.orderNo })).data.find(
      (row) => 'id' in row && row.id === tracker.id,
    );
  expect(await find(root)).toMatchObject({ orderBalance: 0, settlement: { balance: 0, adjustment: 0.35 } });
  expect(await find(sibling)).toBeUndefined();
  await db.order.update({ where: { id: o.id }, data: { billingKey: randomUUID(), managedById: sibling.id } });
  expect(await find(worker)).toBeUndefined();
  expect(await find(root)).toMatchObject({ orderBalance: 0, settlement: { balance: 0, adjustment: 0.35 } });
  await db.orderTracker.update({ where: { id: tracker.id }, data: { financeOrderId: null } });
  expect(await find(root)).not.toHaveProperty('settlement');
});

test('a zero-delta signing forecast is revalidated if the branch rule changes before signing', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ledger-rounding-test-'));
  const prev = process.env.UPLOAD_DIR;
  process.env.UPLOAD_DIR = dir;
  try {
    await save(branch, branch.id, 0, 0);
    const o = await createOrder(100);
    const s = await createReceiptGeneratorSession(root, {
      operationId: randomUUID(),
      orderNo: o.orderNo,
      usdAmount: 99.65,
    });
    const ticket = (await getReceiptGeneratorSession(root, s.data.sessionId)).data;
    expect(ticket.layout).toMatchObject({
      paymentType: 'Initial',
      balanceAfter: 0.35,
      roundingAdjustment: 0,
    });
    expect(ticket.layout.resteAPayer).toContain('99.65');
    await save(branch, branch.id, -5, 5);
    const file = new File(['synthetic'], 'test.png', { type: 'image/png' });
    await expect(
      finalizeReceiptGeneratorSession(root, {
        sessionId: s.data.sessionId,
        receiptId: ticket.receiptId!,
        payerDigest: ticket.ticketDigest,
        receiverDigest: ticket.ticketDigest,
        receiptImage: file,
        payerSignature: file,
        receiverSignature: file,
      }),
    ).rejects.toMatchObject({ status: 409, detail: { reason: 'TICKET_CHANGED' } });
    expect(await active(o)).toHaveLength(0);
    expect((await db.receipt.findUniqueOrThrow({ where: { id: ticket.receiptId! } })).status).toBe(
      'SIGNING_PENDING',
    );
  } finally {
    if (prev === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

test('MuCont cannot reserve a settled deposit from an old preview, or apply it on a new invoice', async () => {
  process.env.MUCONT_INVOICE_ACTOR_ID = root.id;
  await save(branch, branch.id, 0, 0);
  const o = await createOrder(100, a, true);
  const payment = await pay(o, 100.6);
  const request = {
    schemaVersion: 2,
    snapshot: {
      invoiceBatchId: randomUUID(),
      invoiceNo: randomUUID(),
      currency: 'USD',
      invoiceTotal: '50.00',
      customers: [
        {
          billingGroupId: randomUUID(),
          muledgerCustomerId: a.id,
          goodsAmount: '50.00',
          adjustmentAmount: '0.00',
          freightAmount: '0.00',
          totalAmount: '50.00',
          orderRefs: [
            {
              binding: { type: 'LEDGER_ORDER', id: o.id },
              sourceOrderNo: o.orderNo,
              displayOrderNo: o.orderNo + '-NEXT',
            },
          ],
        },
      ],
    },
  };
  const reserve = (expectedRevision: string) =>
    reservePrepayments({
      ...request,
      requestId: randomUUID(),
      mode: 'RECALCULATE',
      previousPlan: null,
      expectedRevision,
    });
  const first = await previewPrepayments(request);
  expect(first.groups[0]).toMatchObject({ availableAmount: '0.60', additionalAmount: '0.60' });
  const held = await reserve(first.revision);
  await save(branch, branch.id, -5, 5);
  const activeForReceipt = () =>
    db.settlementAdjustment.count({ where: { receiptId: payment.id, kind: 'CREDIT', reversedAt: null } });
  expect(await activeForReceipt()).toBe(0);
  await releasePrepaymentPlan(held.plan.planId, {
    schemaVersion: 2,
    requestId: randomUUID(),
    expectedVersion: held.plan.version,
    reason: 'isolated release',
  });
  expect(await activeForReceipt()).toBe(1);
  await expect(reserve(first.revision)).rejects.toMatchObject({ status: 409 });
  const second = await previewPrepayments(request);
  expect(second.groups[0]).toMatchObject({
    availableAmount: '0.00',
    additionalAmount: '0.00',
    remainingAmount: '50.00',
  });
  const plan = await reserve(second.revision);
  expect(plan.groups[0]).toMatchObject({
    prepaymentAmount: '0.00',
    remainingAmount: '50.00',
    allocations: [],
  });
  const reply = await acceptPrepaymentGeneration({
    schemaVersion: 2,
    source: 'MUCONT',
    generationId: randomUUID(),
    publicationSequence: 1,
    documentVersion: 1,
    generatedAt: new Date().toISOString(),
    snapshot: plan.snapshot,
    plan: plan.plan,
    customerSnapshots: plan.snapshot.customers.map((g) => ({
      billingGroupId: g.billingGroupId,
      customerSnapshot: { name: a.name, mark: a.mark, phone: null, city: null },
    })),
  });
  expect(reply.result).toBe('APPLIED');
  expect(await activeForReceipt()).toBe(1);
  expect(
    await db.prepaymentAllocation.count({
      where: { invoiceBatchId: request.snapshot.invoiceBatchId, state: 'APPLIED' },
    }),
  ).toBe(0);
});

test('a used legacy deposit closes per receipt, never taking an unused payment on the same order', async () => {
  await save(branch, branch.id, -5, 5);
  const pool = await db.invoice.upsert({
    where: { invNo: 'DEPOSIT_POOL' },
    create: { invNo: 'DEPOSIT_POOL', createdBy: root.id },
    update: {},
  });
  const from = await db.order.create({
    data: { orderNo: randomUUID(), invoiceId: pool.id, amount: 0, createdBy: root.id, customerId: a.id },
  });
  const dest = await createOrder(100);
  const used = await pay(from, 100.6);
  const move = await runFinancialTransaction((tx) =>
    tx.balanceTransfer.create({
      data: {
        fromOrderId: from.id,
        toOrderId: dest.id,
        sourceReceiptId: used.id,
        createdBy: root.id,
        amount: 100,
        state: 'COMPLETED',
      },
    }),
  );
  const [first] = await active(from);
  expect(first).toMatchObject({ kind: 'LEGACY', receiptId: used.id });
  const fresh = await pay(from, 3);
  expect((await active(from)).map((c) => c.id)).toEqual([first.id]);
  const available = await listSignedBalanceTransferSources(root, from.id);
  expect(available).toMatchObject({ available: '3.00', receipts: [{ id: fresh.id, available: '3.00' }] });
  expect(
    (await loadDepositPool(root, [worker.id, root.id])).rows.find((r) => r.orderId === from.id),
  ).toMatchObject({ availableAmount: '3.00', roundingAmount: '0.60' });
  const timeline = paymentTimeline(
    await db.order.findUniqueOrThrow({ where: { id: from.id }, select: timelineSelect }),
  );
  expect(timeline.get(used.id)).toMatchObject({ balanceAfter: 0, roundingAdjustment: -0.6 });
  expect(timeline.get(fresh.id)?.balanceAfter).toBe(-3);
  await runFinancialTransaction((tx) =>
    tx.balanceTransfer.update({ where: { id: move.id }, data: { state: 'VOIDED' } }),
  );
  expect(await active(from)).toHaveLength(0);
  expect((await listSignedBalanceTransferSources(root, from.id)).available).toBe('103.60');
});

test('a priced legacy pool settles the actual crossing receipt without consuming a later unused deposit', async () => {
  const pool = await db.invoice.findUniqueOrThrow({ where: { invNo: 'DEPOSIT_POOL' } });
  const o = await db.order.create({
    data: { orderNo: randomUUID(), invoiceId: pool.id, amount: 100, createdBy: root.id, customerId: a.id },
  });
  const r = await pay(o, 100.6);
  const [closed] = await active(o);
  expect(closed.receiptId).toBe(r.id);
  await pay(o, 3);
  expect(await active(o)).toMatchObject([{ id: closed.id }]);
  expect((await loadDepositPool(root, [root.id])).rows.find((p) => p.orderId === o.id)).toMatchObject({
    roundingAmount: '0.60',
    availableAmount: '3.00',
  });
});

test('ambiguous ownership on a historical allocation does not prove a deposit tail', async () => {
  await save(branch, branch.id, 0, 0);
  const o = await createOrder(100, a, true);
  const r = await pay(o, 100.6);
  await db.order.update({ where: { id: o.id }, data: { needsCustomerFix: true } });
  await save(branch, branch.id, -5, 5);
  const activeCount = () => db.settlementAdjustment.count({ where: { receiptId: r.id, reversedAt: null } });
  expect(await activeCount()).toBe(0);
  await runFinancialTransaction((tx) =>
    tx.order.update({ where: { id: o.id }, data: { needsCustomerFix: false } }),
  );
  expect(await activeCount()).toBe(1);
});

test('signing and review defer; historical scan is idempotent and transaction rollback preserves raw amounts', async () => {
  const o = await createOrder(100);
  const r = await pay(o, 98, a, 'SIGNING_PENDING');
  expect(await active(o)).toHaveLength(0);
  const request = await db.deletionRequest.create({
    data: { targetType: 'RECEIPT', targetId: r.id, requestedBy: worker.id, reason: 'synthetic' },
  });
  await runFinancialTransaction((tx) =>
    tx.receipt.update({ where: { id: r.id }, data: { status: 'SR_Received' } }),
  );
  expect(await active(o)).toHaveLength(0);
  await runFinancialTransaction((tx) =>
    tx.deletionRequest.update({ where: { id: request.id }, data: { status: 'REJECTED' } }),
  );
  expect(await active(o)).toHaveLength(1);
  const old = await createOrder(100);
  await db.receipt.create({ data: { orderId: old.id, usd: 99, createdBy: root.id, customerId: a.id } });
  const once = (fail = false) =>
    runFinancialTransaction(async (tx) => {
      const plan = await planAdjustments(tx, null, 'HISTORY');
      await applyAdjustments(tx, plan);
      if (fail) throw Error('synthetic rollback');
      return summarize(plan);
    });
  await expect(once(true)).rejects.toThrow('synthetic rollback');
  expect(await active(old)).toHaveLength(0);
  expect((await once()).count).toBeGreaterThan(0);
  expect((await once()).count).toBe(0);
  expect(await active(old)).toHaveLength(1);
});

test('a single invoice can have two buyers with different limits; only the liable party is adjusted', async () => {
  await save(root, branch.id, -5, 5);
  await save(sibling, sibling.id, -10, 1);
  const o = await createOrder(100);
  const request = { orderId: o.id, proposal: { kind: 'PART', amount: '40', customerId: b.id } };
  const pre = await decideRelocation(root, { ...request, action: 'preview' });
  if (!('revision' in pre)) throw Error('missing preview');
  await decideRelocation(root, {
    ...request,
    action: 'submit',
    requestId: randomUUID(),
    revision: pre.revision,
  });
  await pay(o, 58);
  await pay(o, 38, b);
  const book = await readBook(db, root, o.id);
  expect(book.view.shares.map((s) => s.due)).toEqual(['0.00', '2.00']);
  expect(book.view.paid).toBe('96.00');
  expect(book.view.due).toBe('2.00');
  expect((await active(o)).map((r) => r.customerId)).toEqual([a.id]);
});

test('payment history only labels the final effective receipt and uses the persisted decision', async () => {
  await save(branch, branch.id, -5, 5);
  const o = await createOrder(10000);
  const history = async () =>
    paymentTimeline(await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect }));
  const first = await pay(o, 3000);
  const middle = await pay(o, 4000);
  expect((await signingQuotes(db, o.id, [a.id], 2999.65)).get(a.id)).toMatchObject({
    balanceBefore: 3000,
    balanceAfter: 0,
    roundingAdjustment: 0.35,
    suggestedPaymentType: 'Final',
  });
  const last = await pay(o, 2999.65);
  await save(branch, branch.id, 0, 0);
  const rows = await history();
  expect([first, middle, last].map((r) => rows.get(r.id)?.type)).toEqual(['Initial', 'Std', 'Final']);
  expect([first, middle, last].map((r) => rows.get(r.id)?.balanceAfter)).toEqual([7000, 3000, 0]);
  expect(rows.get(last.id)?.roundingAdjustment).toBe(0.35);
  await pay(o, 0.35);
  expect((await history()).get(last.id)?.type).toBe('Std');
  const one = await createOrder(50);
  const payment = await pay(one, 50);
  const oneRow = await db.order.findUniqueOrThrow({ where: { id: one.id }, select: timelineSelect });
  expect(paymentTimeline(oneRow).get(payment.id)?.type).toBe('Full payment');
});

test('moving a manager affects only eligible open balances; unknown ownership is never waived', async () => {
  await save(branch, branch.id, -10, 1);
  await save(sibling, sibling.id, -1, 10);
  const old = await createOrder(100),
    open = await createOrder(100),
    unknown = await createOrder(100);
  await pay(old, 108);
  await pay(open, 98);
  await pay(unknown, 99, b);
  expect(await active(open)).toHaveLength(0);
  const [posted] = await active(old);
  await runFinancialTransaction((tx) =>
    tx.user.update({ where: { id: sales.id }, data: { parentId: sibling.id } }),
  );
  expect((await active(old))[0].id).toBe(posted.id);
  expect((await active(open))[0].branchId).toBe(sibling.id);
  expect(await active(unknown)).toHaveLength(0);
  await runFinancialTransaction((tx) =>
    tx.user.update({ where: { id: sales.id }, data: { parentId: branch.id } }),
  );
});

test('paid transfer inherits only the applied cash of this order, even if its receipt funded several orders', async () => {
  await save(branch, branch.id, -5, 5);
  const first = await createOrder(1001, a, true),
    second = await createOrder(1100, a, true),
    pool = await createOrder(3000);
  const r = await db.receipt.create({
    data: {
      orderId: pool.id,
      usd: 3000,
      customerId: a.id,
      isDeposit: true,
      createdBy: root.id,
      status: 'SR_Received',
    },
  });
  const f = await db.receiptFunding.create({
    data: {
      receiptId: r.id,
      originalReceiptId: r.id,
      originalOrderId: pool.id,
      originalCustomerId: a.id,
      receivedAmount: 3000,
      receiptSnapshot: {},
    },
  });
  const credit = await db.prepaymentCredit.create({
    data: { fundingId: f.id, customerId: a.id, amount: 3000 },
  });
  for (const [o, amount] of [
    [first, 500],
    [second, 1000],
  ] as const)
    await db.prepaymentAllocation.create({
      data: { orderId: o.id, creditId: credit.id, fundingId: f.id, amount, state: 'APPLIED' },
    });
  const requestId = await move(first, { kind: 'PAID', receiptIds: [r.id], customerId: c.id });
  expect(await active(first)).toHaveLength(0);
  expect((await readBook(db, root, first.id)).view.shares.map((s) => s.due)).toEqual(['501.00', '0.00']);
  expect((await readBook(db, root, second.id)).view.due).toBe('100.00');
  expect(
    (await listPrepaymentCredits(root)).credits.find((x) => x.creditId === credit.id)?.availableAmount,
  ).toBe('1500.00');
  const prior = await db.orderRelocation.findUniqueOrThrow({ where: { requestId } });
  await move(first, { kind: 'REVOKE', moveId: prior.id });
  expect((await readBook(db, root, first.id)).view.due).toBe('501.00');
});

test.each(['INVOICE_WRITE', 'BULK_IMPORT', 'APPEND'] as const)(
  'settled legacy cash cannot be recycled via same number %s',
  async (operationSource) => {
    const pool = await db.invoice.findUniqueOrThrow({ where: { invNo: 'DEPOSIT_POOL' } });
    const o = await db.order.create({
      data: {
        orderNo: run + operationSource.replace('_', ''),
        invoiceId: pool.id,
        amount: 0,
        customerId: a.id,
        createdBy: root.id,
      },
    });
    const other = await createOrder(100);
    const used = await pay(o, 100.6);
    await db.receipt.update({ where: { id: used.id }, data: { isDeposit: true } });
    await runFinancialTransaction((tx) =>
      tx.balanceTransfer.create({
        data: {
          fromOrderId: o.id,
          toOrderId: other.id,
          sourceReceiptId: used.id,
          createdBy: root.id,
          amount: 100,
          state: 'COMPLETED',
        },
      }),
    );
    const fresh = await pay(o, 3);
    const [settled] = await active(o);
    expect(settled).toMatchObject({ kind: 'LEGACY', receiptId: used.id });
    const row = { orderNo: o.orderNo, amount: 10, customerId: a.id, customerMark: a.mark };
    const invNo = run + 'NEW' + operationSource;
    await expect(
      operationSource === 'APPEND'
        ? addInvoiceOrder(root, { invoiceId: other.invoiceId, ...row })
        : saveInvoiceWithOrders({
            currentUser: root,
            orders: [row],
            operationSource,
            invNo,
            createdBy: root.id,
          }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await db.invoice.count({ where: { invNo } })).toBe(0);
    expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).amount.toNumber()).toBe(0);
    expect((await active(o)).map((x) => x.id)).toEqual([settled.id]);
    expect(await listSignedBalanceTransferSources(root, o.id)).toMatchObject({
      available: '3.00',
      receipts: [{ id: fresh.id }],
    });
  },
);

test.each([99.65, 100.6])(
  'ALL moves the full responsibility without changing cash %s, even after review or reversal',
  async (usd) => {
    await save(branch, branch.id, -5, 5);
    for (const action of ['direct', 'approve', 'reject']) {
      const actor = action === 'direct' ? root : branch;
      const o = await createOrder(100, a, false, actor);
      const receipt = await pay(o, usd);
      const requestId = await move(o, { kind: 'ALL', customerId: c.id }, actor);
      const m = await db.orderRelocation.findUniqueOrThrow({ where: { requestId } });
      expect(m.amount.toNumber()).toBe(100);
      if (action !== 'direct') {
        const row = (await relocationInbox(root)).find((x) => x.requestId === requestId)!;
        expect(row.hold).toBeFalsy();
        expect(row).toMatchObject({
          projected: {
            originalDue: '0.00',
            targetDue: '0.00',
            inheritedSurplus: usd > 100 ? '0.60' : '0.00',
          },
        });
        await decideRelocation(root, {
          action,
          requestId,
          reviewRevision: row.reviewRevision,
          assignments: {},
        });
      }
      if (action !== 'reject') {
        expect(await active(o)).toMatchObject([{ customerId: c.id, receiptId: receipt.id }]);
        expect((await readBook(db, root, o.id)).view.shares).toMatchObject([
          { amount: '0.00', paid: '0.00', due: '0.00' },
          { amount: '100.00', paid: usd.toFixed(2), due: '0.00' },
        ]);
        await move(o, { kind: 'REVOKE', moveId: m.id });
      }
      expect(await active(o)).toMatchObject([{ customerId: a.id, receiptId: receipt.id }]);
      expect((await readBook(db, root, o.id)).view.paid).toBe(usd.toFixed(2));
    }
  },
);

test.each([false, true])(
  'top-up uses actual remaining responsibility only once, allocated=%s',
  async (allocated) => {
    const o = await createOrder(100, a, allocated);
    await move(o, { kind: 'PART', amount: '40', customerId: c.id });
    await pay(o, 60);
    await pay(o, 38, c);
    expect(await active(o)).toMatchObject([{ customerId: c.id }]);
    const r = await pay(o, 2, c);
    const attributions = await db.orderPaymentAttribution.findMany({
      where: { receiptId: r.id, closedAt: null },
    });
    expect(attributions.map((p) => [p.kind, p.amount.toNumber()])).toEqual([['PAYMENT', 2]]);
    expect((await readBook(db, root, o.id)).view.paid).toBe('100.00');
    expect(await active(o)).toHaveLength(0);
  },
);

test('a second unpaid responsibility of the same buyer is never closed by the first payment', async () => {
  const o = await createOrder(100);
  const give = (amount: string) => move(o, { kind: 'PART', amount, customerId: c.id });
  await give('40');
  const first = await pay(o, 38, c);
  const [closed] = await active(o);
  expect(closed).toMatchObject({ customerId: c.id, receiptId: first.id });
  await give('3');
  const shares = async () => (await readBook(db, root, o.id)).view.shares;
  expect((await active(o)).map((x) => x.id)).toEqual([closed.id]);
  expect((await shares()).map((s) => s.due)).toEqual(['57.00', '3.00']);
  expect((await listInvoiceRecords(root, o.orderNo)).data[0].invBalance).toBe(60);
  expect((await signingQuotes(db, o.id, [c.id], 2)).get(c.id)).toMatchObject({
    balanceAfter: 3,
    roundingAdjustment: 0,
    suggestedPaymentType: 'Standard',
  });
  await pay(o, 2, c);
  expect(await active(o)).toHaveLength(0);
  expect((await shares())[1].due).toBe('3.00');
  const last = await pay(o, 2.75, c);
  expect((await shares())[1].due).toBe('0.00');
  expect(await active(o)).toMatchObject([{ receiptId: last.id, customerId: c.id }]);
  const history = paymentTimeline(
    await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect }),
  );
  expect(history.get(last.id)).toMatchObject({ type: 'Final', balanceAfter: 0, roundingAdjustment: 0.25 });
});

test('invoice outstanding does not net overpayment from a different order', async () => {
  const o = await createOrder(100);
  const second = await db.order.create({
    data: {
      orderNo: randomUUID(),
      amount: 100,
      invoiceId: o.invoiceId,
      customerId: b.id,
      createdBy: root.id,
    },
  });
  await save(sibling, sibling.id, -5, 5);
  await pay(o, 110);
  await pay(second, 90, b);
  expect((await listInvoiceRecords(root, o.orderNo)).data[0].invBalance).toBe(10);
});

test.each([0, 30])(
  'lookup, ticket, signature and export agree despite stale payment type, previous=%s',
  async (prior) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ledger-ticket-'));
    const before = process.env.UPLOAD_DIR;
    process.env.UPLOAD_DIR = dir;
    try {
      const o = await createOrder(100);
      if (prior) await pay(o, prior);
      const amount = 99.65 - prior;
      const expected = prior ? 'Final' : 'Full payment';
      const lookup = await lookupReceiptGeneratorOrderContext(root, o.orderNo, amount);
      expect(lookup.data.preview?.paymentType).toBe(prior ? 'Final' : 'Full');
      const s = await createReceiptGeneratorSession(root, {
        operationId: randomUUID(),
        orderNo: o.orderNo,
        usdAmount: amount,
        paymentType: 'Standard',
      });
      const ticket = (await getReceiptGeneratorSession(root, s.data.sessionId)).data;
      expect(ticket.layout.paymentType).toBe(prior ? 'Final' : 'Full');
      const file = new File(['synthetic'], 'test.png', { type: 'image/png' });
      await finalizeReceiptGeneratorSession(root, {
        sessionId: s.data.sessionId,
        receiptId: ticket.receiptId!,
        payerDigest: ticket.ticketDigest,
        receiverDigest: ticket.ticketDigest,
        receiptImage: file,
        payerSignature: file,
        receiverSignature: file,
      });
      expect(
        paymentTimeline(
          await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect }),
        ).get(ticket.receiptId!)?.type,
      ).toBe(expected);
    } finally {
      if (before === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = before;
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.each(['direct', 'approve', 'reject'])(
  'new lot does not free the same buyer’s settled surplus: %s',
  async (action) => {
    await save(branch, branch.id, -5, 5);
    const actor = action === 'direct' ? root : branch;
    const o = await createOrder(100, a, false, actor);
    await move(o, { kind: 'PART', customerId: c.id, amount: '40' });
    const r = await pay(o, 40.6, c);
    const [closed] = await active(o);
    expect(closed).toMatchObject({ kind: 'EXCESS', customerId: c.id, receiptId: r.id });
    const part = await db.orderPaymentAttribution.findFirstOrThrow({
      where: { receiptId: r.id, kind: 'EXCESS' },
    });
    const check = async (due: string) => {
      expect((await active(o)).map((s) => s.id)).toEqual([closed.id]);
      const history = paymentTimeline(
        await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect }),
      );
      expect(history.get(r.id)).toMatchObject({
        type: 'Full payment',
        balanceAfter: 0,
        roundingAdjustment: -0.6,
      });
      const book = await readBook(db, root, o.id);
      expect(book.view.unassigned).toEqual([]);
      expect(book.view.shares.find((s) => s.customerId === c.id)?.due).toBe(due);
      await expect(
        decideRelocation(root, {
          action: 'preview',
          orderId: o.id,
          proposal: { kind: 'MATCH', partId: part.id, customerId: c.id },
        }),
      ).rejects.toMatchObject({ status: 409 });
    };
    await check('0.00');
    const requestId = await move(o, { kind: 'PART', amount: '10', customerId: c.id }, actor);
    await check('10.00');
    if (action !== 'direct') {
      const row = (await relocationInbox(root)).find((x) => x.requestId === requestId)!;
      await decideRelocation(root, {
        action,
        requestId,
        reviewRevision: row.reviewRevision,
        assignments: {},
      });
    }
    if (action !== 'reject') {
      await check('10.00');
      const m = await db.orderRelocation.findUniqueOrThrow({ where: { requestId } });
      await move(o, { kind: 'REVOKE', moveId: m.id });
    }
    await check('0.00');
  },
);

test('later paid lots have their own closing ticket without retroactively opening the previous one', async () => {
  const o = await createOrder(100);
  await move(o, { kind: 'PART', amount: '40', customerId: c.id });
  const first = await pay(o, 39, c);
  await move(o, { kind: 'PART', amount: '10', customerId: c.id });
  const second = await pay(o, 11, c);
  const events = paymentTimeline(
    await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect }),
  );
  expect(events.get(second.id)).toMatchObject({ type: 'Final', balanceAfter: 0 });
  // The top-up really repaid the old one-dollar shortfall, not a second waiver.
  expect(events.get(first.id)).toMatchObject({ type: 'Initial', balanceAfter: 1, roundingAdjustment: 0 });
  const o2 = await createOrder(100);
  await move(o2, { kind: 'PART', amount: '40', customerId: c.id });
  const paid = await pay(o2, 40.6, c);
  await move(o2, { kind: 'PART', amount: '10', customerId: c.id });
  const next = await pay(o2, 10, c);
  const rows = paymentTimeline(
    await db.order.findUniqueOrThrow({ where: { id: o2.id }, select: timelineSelect }),
  );
  expect(rows.get(paid.id)).toMatchObject({
    type: 'Full payment',
    balanceAfter: 0,
    roundingAdjustment: -0.6,
  });
  expect(rows.get(next.id)).toMatchObject({ type: 'Final', balanceAfter: 0 });
});

test.each([true, false])(
  'timeline excludes unmatched excess on a different lot, allocated=%s',
  async (allocated) => {
    const o = await createOrder(100, a, allocated);
    const early = await pay(o, 50);
    await move(o, { kind: 'PART', amount: '40', customerId: c.id });
    const first = await pay(o, 45.01, c);
    await move(o, { kind: 'PART', amount: '10', customerId: c.id });
    const second = await pay(o, 10, c);
    const rows = paymentTimeline(
      await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect }),
    );
    expect(rows.get(first.id)).toMatchObject({ type: 'Initial', balanceAfter: -5.01, roundingAdjustment: 0 });
    expect(rows.get(second.id)).toMatchObject({ type: 'Final', balanceAfter: 0, roundingAdjustment: 0 });
    expect(rows.get(early.id)).toMatchObject({ type: 'Initial', balanceAfter: 50, roundingAdjustment: 0 });
  },
);

test('an extra unspent receipt after exact settlement is neither rounded nor marked final', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ledger-unapplied-'));
  const before = process.env.UPLOAD_DIR;
  process.env.UPLOAD_DIR = dir;
  try {
    const o = await createOrder(100, a, true);
    const exact = await pay(o, 100);
    const expected = { balanceBefore: 0, balanceAfter: -3, roundingAdjustment: 0, paymentType: 'Standard' };
    expect((await lookupReceiptGeneratorOrderContext(root, o.orderNo, 3)).data.preview).toMatchObject(
      expected,
    );
    const s = await createReceiptGeneratorSession(root, {
      operationId: randomUUID(),
      orderNo: o.orderNo,
      usdAmount: 3,
      paymentType: 'Final',
    });
    const ticket = (await getReceiptGeneratorSession(root, s.data.sessionId)).data;
    expect(ticket.layout).toMatchObject(expected);
    const file = new File(['synthetic'], 'test.png', { type: 'image/png' });
    await finalizeReceiptGeneratorSession(root, {
      sessionId: s.data.sessionId,
      receiptId: ticket.receiptId!,
      payerDigest: ticket.ticketDigest,
      receiverDigest: ticket.ticketDigest,
      receiptImage: file,
      payerSignature: file,
      receiverSignature: file,
    });
    expect(
      (await listPrepaymentCredits(root)).credits.find((row) => row.receiptId === ticket.receiptId),
    ).toMatchObject({
      availableAmount: '3.00',
      usedAmount: '0.00',
      roundingAmount: '0.00',
    });
    expect(await active(o)).toEqual([]);
    const events = paymentTimeline(
      await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect }),
    );
    expect(events.get(exact.id)).toMatchObject({ type: 'Full payment', balanceAfter: 0 });
    expect(events.get(ticket.receiptId!)).toMatchObject({
      type: 'Std',
      balanceAfter: -3,
      roundingAdjustment: 0,
    });
  } finally {
    if (before === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = before;
    await rm(dir, { recursive: true, force: true });
  }
});

test('partial rounding survives ticket reload, buyer change and both signatures', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ledger-lots-'));
  const before = process.env.UPLOAD_DIR;
  process.env.UPLOAD_DIR = dir;
  try {
    const o = await createOrder(100);
    for (const amount of ['40', '3']) await move(o, { kind: 'PART', amount, customerId: c.id });
    const s = await createReceiptGeneratorSession(root, {
      operationId: randomUUID(),
      orderNo: o.orderNo,
      buyerId: c.id,
      usdAmount: 38,
      paymentType: 'Standard',
    });
    const reload = async () => (await getReceiptGeneratorSession(root, s.data.sessionId)).data;
    const expected = { balanceBefore: 43, balanceAfter: 3, roundingAdjustment: 2, paymentType: 'Initial' };
    const first = await reload();
    expect(first.layout).toMatchObject(expected);
    const other = (await changeSigningBuyer(root, s.data.sessionId, a.id, first.ticketDigest)).data;
    expect(other.layout).toMatchObject({ balanceAfter: 19, roundingAdjustment: 0 });
    await changeSigningBuyer(root, s.data.sessionId, c.id, other.ticketDigest);
    const ticket = await reload();
    expect(ticket.layout).toMatchObject(expected);
    const file = new File(['test'], 'receipt.png', { type: 'image/png' });
    await finalizeReceiptGeneratorSession(root, {
      sessionId: s.data.sessionId,
      receiptId: ticket.receiptId!,
      payerDigest: ticket.ticketDigest,
      receiverDigest: ticket.ticketDigest,
      receiptImage: file,
      payerSignature: file,
      receiverSignature: file,
    });
    expect((await readBook(db, root, o.id)).view.shares[1].due).toBe('3.00');
    const timeline = paymentTimeline(
      await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect }),
    );
    expect(timeline.get(ticket.receiptId!)).toMatchObject({
      balanceAfter: 3,
      roundingAdjustment: 2,
      type: 'Initial',
    });
  } finally {
    if (before === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = before;
    await rm(dir, { recursive: true, force: true });
  }
});

test.each([false, true])(
  'ALL shows the recipient policy and invalidates stale previews, strict source=%s',
  async (strict) => {
    await save(branch, branch.id, -5, strict ? 1 : 5);
    await save(sibling, sibling.id, -10, strict ? 5 : 1);
    const o = await createOrder(100);
    await pay(o, 98);
    const initial = strict ? '2.00' : '0.00',
      target = strict ? '0.00' : '2.00';
    const proposal = { kind: 'ALL', customerId: b.id };
    const pre = await decideRelocation(root, { action: 'preview', orderId: o.id, proposal });
    if (!('revision' in pre)) throw Error('missing preview');
    expect(pre.preview).toMatchObject({ before: initial, after: '0.00', targetAfter: target });
    await save(sibling, sibling.id, -10, strict ? 1 : 5);
    await expect(
      decideRelocation(root, {
        action: 'submit',
        orderId: o.id,
        proposal,
        requestId: randomUUID(),
        revision: pre.revision,
      }),
    ).rejects.toMatchObject({ status: 409 });
    await save(sibling, sibling.id, -10, strict ? 5 : 1);
    const requestId = await move(o, proposal);
    expect((await readBook(db, root, o.id)).view.shares[1].due).toBe(target);
    const m = await db.orderRelocation.findUniqueOrThrow({ where: { requestId } });
    const undo = { kind: 'REVOKE', moveId: m.id };
    const revoke = await decideRelocation(root, { action: 'preview', orderId: o.id, proposal: undo });
    expect(revoke).toMatchObject({
      preview: { before: '0.00', after: initial, targetBefore: target, targetAfter: '0.00' },
    });
    await move(o, undo);
    expect((await readBook(db, root, o.id)).view.shares[0].due).toBe(initial);
  },
);

test('a changed rule requires a new approval preview without reapplying the transfer', async () => {
  await save(branch, branch.id, -5, 5);
  const o = await createOrder(100, a, false, branch);
  await pay(o, 98);
  const requestId = await move(o, { kind: 'ALL', customerId: c.id }, branch);
  const inbox = async () => (await relocationInbox(root)).find((x) => x.requestId === requestId)!;
  const first = await inbox();
  expect(first.projected?.targetDue).toBe('0.00');
  await save(branch, branch.id, -5, 1);
  const approve = (reviewRevision: string) =>
    decideRelocation(root, { action: 'approve', requestId, reviewRevision, assignments: {} });
  await expect(approve(first.reviewRevision)).rejects.toMatchObject({ status: 409 });
  const latest = await inbox();
  expect(latest.projected?.targetDue).toBe('2.00');
  await approve(latest.reviewRevision);
  expect((await readBook(db, root, o.id)).view.shares[1].due).toBe('2.00');
});

test.each([false, true])(
  'moving available credit does not rewrite historical cash or receipt type, tracker=%s',
  async (tracker) => {
    await save(branch, branch.id, -5, 5);
    const o = await createOrder(100, a, true),
      r = await pay(o, 105.01);
    const check = async () => {
      const events = paymentTimeline(
        await db.order.findUniqueOrThrow({ where: { id: o.id }, select: timelineSelect }),
      );
      expect(events.get(r.id)).toMatchObject({ type: 'Initial', balanceAfter: -5.01, roundingAdjustment: 0 });
    };
    await check();
    const no = randomUUID();
    const target = tracker
      ? await db.orderTracker.create({
          data: {
            orderNo: no,
            normalizedOrderNo: no,
            createdBy: root.id,
            customerId: b.id,
            orderBalance: 100,
          },
        })
      : await createOrder(100, b, true);
    const credit = (await listPrepaymentCredits(root)).credits.find((cr) => cr.receiptId === r.id)!;
    const t = await transferPrepayment(root, {
      requestId: randomUUID(),
      creditId: credit.creditId,
      expectedRevision: credit.revision,
      amount: '5.01',
      targetCustomerId: b.id,
      targetBinding: { type: tracker ? 'LEDGER_TRACKER' : 'LEDGER_ORDER', id: target.id },
      reason: 'synthetic',
    });
    await check();
    if (tracker) {
      await reversePrepaymentTransfer(root, t.transferId, { requestId: randomUUID(), reason: 'test' });
      await check();
    }
  },
);

test('pinned offline tool rejects stale approval, reports aggregate evidence only and safely repeats', async () => {
  const o = await createOrder(100);
  const r = await db.receipt.create({
    data: { orderId: o.id, usd: 99.45, createdBy: root.id, customerId: a.id },
  });
  const output = path.join(process.env.MULEDGER_RELIABILITY_BACKUP_DIR!, run + '.cjs');
  execFileSync('node_modules/.bin/esbuild', [
    'scripts/settlement-history.ts',
    '--bundle',
    '--platform=node',
    '--target=node22',
    '--external:@prisma/client',
    '--outfile=' + output,
    '--log-level=error',
  ]);
  const call = (...args: string[]) =>
    spawnSync(process.execPath, [output, ...args], {
      env: {
        NODE_ENV: 'test',
        DATABASE_URL: process.env.DATABASE_URL,
        NODE_PATH: path.resolve('node_modules'),
      },
      encoding: 'utf8',
    });
  const preview = call('preview');
  expect(preview.status).toBe(0);
  expect(preview.stdout).not.toContain(o.id);
  const old = JSON.parse(preview.stdout);
  expect(old.sourceCounts.ORDER).toBeGreaterThan(0);
  await db.receipt.update({ where: { id: r.id }, data: { usd: 99.65 } });
  const stale = call('apply', old.revision);
  expect(stale.status).toBe(1);
  expect(stale.stderr).toContain('"stage":"approve"');
  expect(await active(o)).toHaveLength(0);
  const latest = JSON.parse(call('preview').stdout);
  expect(JSON.parse(call('apply', latest.revision).stdout).inserted).toBe(latest.count);
  expect(call('apply', latest.revision).status).toBe(1);
  expect(JSON.parse(call('preview').stdout).count).toBe(0);
  expect(await active(o)).toHaveLength(1);
  expect((await db.receipt.findUniqueOrThrow({ where: { id: r.id } })).usd.toNumber()).toBe(99.65);
}, 30000);
