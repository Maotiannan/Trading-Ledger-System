import { PrismaClient, ReceiptStatus } from '@prisma/client';
import { db } from '@/lib/db';
import { beginSignedBalanceTransfer, listSignedBalanceTransferSources, releaseSignedTransfer } from '@/lib/signed-balance-transfer';
import { repairOrderBalanceCacheIfNeeded, updateOrderBalance, assertReceiptRemovalDoesNotStrandTransfer } from '@/lib/order-balance-service';
import { runFinancialTransaction } from '@/lib/transaction';
import { lockReceiptBalances, lockOrderBalances, lockOrderSnapshots } from '@/lib/order-balance-lock';
import { getDashboardSummary } from '@/lib/dashboard-summary-service';
import { updateReceiptRecord } from '@/lib/receipt-service';
import { createDeletionRequest, reviewDeletionRequest } from '@/lib/deletion-service';
import { cleanupStaleSigningPendingReceipts } from '@/lib/uploaded-asset-maintenance';
import { restoreRecoveryEntry } from '@/lib/recovery-service';

const observer = new PrismaClient();
let actor: Awaited<ReturnType<typeof db.user.create>>;
let serial = 0;
let customerId: string;
const label = () => `reliability-${Date.now()}-${++serial}`;

function assertIsolation() {
  const url = new URL(process.env.DATABASE_URL || '');
  if (process.env.MULEDGER_RELIABILITY_ISOLATED !== 'true' || url.hostname !== '127.0.0.1'
    || url.pathname !== '/muledger_reliability_test') throw new Error('Requires the isolated reliability MySQL database');
}

async function order(amount = 100, paid = 150, pending = 0) {
  const invoice = await db.invoice.create({ data: { invNo: label(), createdBy: actor.id } });
  const row = await db.order.create({ data: { invoiceId: invoice.id, orderNo: label(), amount, orderBalance: amount - paid, createdBy: actor.id, customerId } });
  if (paid) await db.receipt.create({ data: { orderId: row.id, orderNo: row.orderNo, usd: paid, status: 'SR_Received', createdBy: actor.id, customerId } });
  if (pending) await db.receipt.create({ data: { orderId: row.id, orderNo: row.orderNo, usd: pending, status: 'SIGNING_PENDING', createdBy: actor.id } });
  return row;
}

async function waitForLockWaits(minimum = 1) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const [row] = await observer.$queryRaw<Array<{ count: bigint }>>`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;
    if (Number(row.count) >= minimum) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Did not observe ${minimum} real InnoDB lock waits`);
}

async function holdOrder(id: string) {
  let acquired!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { acquired = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const done = observer.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${id} FOR UPDATE`;
    acquired();
    await gate;
  }, { timeout: 15000 });
  await ready;
  return { release, done };
}

beforeAll(async () => {
  assertIsolation();
  actor = await db.user.create({ data: { email: `${label()}@example.invalid`, password: 'test-not-a-login', role: 'ADMIN', level: 1 } });
  const mark = label();
  customerId = (await db.customer.create({ data: { mark, normalizedMark: mark, orderName: mark, name: 'Isolated customer', phone: '', city: '', createdBy: actor.id, ownerId: actor.id } })).id;
});
afterAll(async () => { await Promise.all([db.$disconnect(), observer.$disconnect()]); });

test('two concurrent transfers of 40 cannot spend an overpayment of 50 twice', async () => {
  const source = await order();
  const [a, b] = await Promise.all([order(100, 0), order(100, 0)]);
  const held = await holdOrder(source.id);
  const transfers = Promise.allSettled([a, b].map((target) => beginSignedBalanceTransfer(actor, {
    fromOrderId: source.id, toOrderNo: target.orderNo, transferAmount: 40, requestId: label(),
  })));
  try { await waitForLockWaits(2); } finally { held.release(); }
  await held.done;
  const results = await transfers;
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
  const updated = await db.order.findUniqueOrThrow({ where: { id: source.id } });
  expect(Number(updated.orderBalance)).toBe(-50);
  expect((await listSignedBalanceTransferSources(actor, source.id)).available).toBe('10.00');
  expect(await db.balanceTransfer.count({ where: { fromOrderId: source.id } })).toBe(1);
  expect(await db.auditLog.count({ where: { action: 'balance-transfer.reserved', metadata: { path: '$.sourceReceiptId', equals: (await db.receipt.findFirstOrThrow({ where: { orderId: source.id } })).id } } })).toBe(1);
});

test('pending signatures do not increase transferable money', async () => {
  const source = await order(100, 150, 100);
  const target = await order(100, 0);
  await expect(beginSignedBalanceTransfer(actor, { fromOrderId: source.id, toOrderNo: target.orderNo, transferAmount: 80, requestId: label() }))
    .rejects.toMatchObject({ status: 409 });
  expect(await db.balanceTransfer.count({ where: { fromOrderId: source.id } })).toBe(0);
});

test('same mutation intent concurrent retry commits exactly one receipt and transfer', async () => {
  const source = await order();
  const target = await order(100, 0);
  const payload = { fromOrderId: source.id, toOrderNo: target.orderNo, transferAmount: 40, requestId: label() };
  const results = await Promise.all([beginSignedBalanceTransfer(actor, payload), beginSignedBalanceTransfer(actor, payload)]);
  expect(results[0]).toEqual(results[1]);
  expect(await db.balanceTransfer.count({ where: { fromOrderId: source.id } })).toBe(1);
  expect(await db.receipt.count({ where: { orderId: target.id } })).toBe(1);
  await expect(beginSignedBalanceTransfer(actor, { ...payload, transferAmount: 5 })).rejects.toMatchObject({ status: 409 });
});

test('an unrelated reader is not blocked by a locked reservation', async () => {
  const [source, other, target] = await Promise.all([order(), order(), order(100, 0)]);
  const held = await holdOrder(source.id);
  const blocked = beginSignedBalanceTransfer(actor, { fromOrderId: source.id, toOrderNo: target.orderNo, transferAmount: 40, requestId: label() });
  try {
    await waitForLockWaits();
    const preview = await listSignedBalanceTransferSources(actor, other.id);
    expect(preview.available).toBe('50.00');
  } finally { held.release(); await held.done; await blocked; }
});

test('repair waits for the order lock before reading and never overwrites new payment with an old snapshot', async () => {
  const source = await order(100, 0);
  let release!: () => void;
  let acquired!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { acquired = resolve; });
  const payment = observer.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${source.id} FOR UPDATE`;
    acquired();
    await gate;
    await tx.receipt.create({ data: { orderId: source.id, usd: 60, status: ReceiptStatus.RECEIVED, createdBy: actor.id } });
    await tx.order.update({ where: { id: source.id }, data: { orderBalance: 40 } });
  }, { timeout: 15000 });
  await ready;
  const repair = repairOrderBalanceCacheIfNeeded({ ...source, orderBalance: 999, receipts: [] }, db, { actorId: actor.id, source: 'isolation-test' });
  try { await waitForLockWaits(); } finally { release(); }
  await payment;
  const result = await repair;
  expect(result.computed).toBe(40);
  expect(Number((await db.order.findUniqueOrThrow({ where: { id: source.id } })).orderBalance)).toBe(40);
});

test('a used overpayment cannot be removed leaving a stranded transfer', async () => {
  const source = await order();
  const target = await order(100, 0);
  await beginSignedBalanceTransfer(actor, { fromOrderId: source.id, toOrderNo: target.orderNo, transferAmount: 40, requestId: label() });
  const receipt = await db.receipt.findFirstOrThrow({ where: { orderId: source.id } });
  await expect(runFinancialTransaction(async (tx) => {
    await lockReceiptBalances(tx, [receipt.id]);
    await assertReceiptRemovalDoesNotStrandTransfer(tx, source.id, receipt.usd, receipt.status);
    await tx.receipt.delete({ where: { id: receipt.id } });
    await updateOrderBalance(source.id, tx);
  })).rejects.toMatchObject({ status: 409 });
  expect(await db.receipt.count({ where: { id: receipt.id } })).toBe(1);
});

test('dashboard summary computes correct balances and does not repair caches on GET', async () => {
  const row = await order(28674, 10000);
  await db.receipt.create({ data: { orderId: row.id, usd: 15000, status: 'Waiting_SWIFT', createdBy: actor.id } });
  await db.order.update({ where: { id: row.id }, data: { orderBalance: 38674 } });
  const before = await db.order.findUniqueOrThrow({ where: { id: row.id } });
  const audits = await db.auditLog.count();
  const result = await getDashboardSummary(actor);
  expect(Number(result.unpaidTotal)).toBeGreaterThanOrEqual(3674);
  const after = await db.order.findUniqueOrThrow({ where: { id: row.id } });
  expect(Number(after.orderBalance)).toBe(38674);
  expect(after.updatedAt).toEqual(before.updatedAt);
  expect(await db.auditLog.count()).toBe(audits);
  await runFinancialTransaction(async (tx) => { await lockOrderBalances(tx, [row.id]); await updateOrderBalance(row.id, tx); });
  expect(Number((await db.order.findUniqueOrThrow({ where: { id: row.id } })).orderBalance)).toBe(3674);
});

test('merge snapshot is validated after locking, rather than applying an old amount', async () => {
  const source = await order(100, 0);
  await db.order.update({ where: { id: source.id }, data: { amount: 200, updatedAt: new Date(source.updatedAt.getTime() + 1000) } });
  await expect(runFinancialTransaction((tx) => lockOrderSnapshots(tx, [source]))).rejects.toMatchObject({ status: 409 });
  expect(Number((await db.order.findUniqueOrThrow({ where: { id: source.id } })).amount)).toBe(200);
});

test('upsert update and checked relation connect use destination order locks', async () => {
  const source = await order(100, 25);
  const target = await order(100, 0);
  const receipt = await db.receipt.findFirstOrThrow({ where: { orderId: source.id } });
  const held = await holdOrder(target.id);
  const update = runFinancialTransaction(async (tx) => {
    await tx.receipt.upsert({ where: { id: receipt.id }, create: { usd: 25, createdBy: actor.id },
      update: { order: { connect: { id: target.id } } } });
    await updateOrderBalance(source.id, tx);
    await updateOrderBalance(target.id, tx);
  });
  try { await waitForLockWaits(); } finally { held.release(); }
  await held.done;
  await update;
  expect((await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } })).orderId).toBe(target.id);
  expect(Number((await db.order.findUniqueOrThrow({ where: { id: source.id } })).orderBalance)).toBe(100);
  expect(Number((await db.order.findUniqueOrThrow({ where: { id: target.id } })).orderBalance)).toBe(75);
});

test('transfer competing with receipt rebinding never spends money removed from the source', async () => {
  const source = await order();
  const [transferTarget, rebindTarget] = await Promise.all([order(100, 0), order(100, 0)]);
  const receipt = await db.receipt.findFirstOrThrow({ where: { orderId: source.id } });
  const held = await holdOrder(source.id);
  const results = Promise.allSettled([
    beginSignedBalanceTransfer(actor, { fromOrderId: source.id, toOrderNo: transferTarget.orderNo, transferAmount: 40, requestId: label() }),
    updateReceiptRecord({ currentUser: actor, receiptId: receipt.id, payload: { receiptNo: receipt.receiptNo,
      date: null, tel: null, orderNo: rebindTarget.orderNo, invNo: null, customerMark: null, payer: null } }),
  ]);
  try { await waitForLockWaits(2); } finally { held.release(); }
  await held.done;
  const settled = await results;
  expect(settled.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(settled.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: expect.any(Number) } });
  const moved = (await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } })).orderId !== source.id;
  expect(await db.balanceTransfer.count({ where: { fromOrderId: source.id } })).toBe(moved ? 0 : 1);
  expect(Number((await db.order.findUniqueOrThrow({ where: { id: source.id } })).orderBalance)).toBe(moved ? 100 : -50);
});

test('transfer competing with approved receipt deletion cannot leave a half transfer or lost payment', async () => {
  const source = await order();
  const target = await order(100, 0);
  const receipt = await db.receipt.findFirstOrThrow({ where: { orderId: source.id } });
  const request = await db.deletionRequest.create({ data: { targetType: 'RECEIPT', targetId: receipt.id, requestedBy: actor.id } });
  const held = await holdOrder(source.id);
  const results = Promise.allSettled([
    beginSignedBalanceTransfer(actor, { fromOrderId: source.id, toOrderNo: target.orderNo, transferAmount: 40, requestId: label() }),
    reviewDeletionRequest({ currentUser: actor, action: 'approve', requestId: request.id }),
  ]);
  try { await waitForLockWaits(2); } finally { held.release(); }
  await held.done;
  const settled = await results;
  expect(settled.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(await db.receipt.findUnique({ where: { id: receipt.id } })).toBeNull();
  expect(await db.balanceTransfer.count({ where: { fromOrderId: source.id } })).toBe(0);
  expect((await db.deletionRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('APPROVED');
  expect(Number((await db.order.findUniqueOrThrow({ where: { id: source.id } })).orderBalance)).toBe(100);
});

test('archived transfer retains its intent and recovery cannot reserve funds consumed meanwhile', async () => {
  const source = await order();
  const [first, second] = await Promise.all([order(100, 0), order(100, 0)]);
  const input = { fromOrderId: source.id, toOrderNo: first.orderNo, transferAmount: 40, requestId: label() };
  const draft = await beginSignedBalanceTransfer(actor, input);
  await db.receiptGeneratorSession.update({ where: { id: draft.sessionId }, data: { createdAt: new Date('2001-01-01T00:00:00Z') } });
  await cleanupStaleSigningPendingReceipts();
  const archive = await db.recoveryEntry.findFirstOrThrow({ where: { resourceId: draft.receiptId, kind: 'SIGNING_RECEIPT' } });
  expect(await db.receipt.findUnique({ where: { id: draft.receiptId } })).toBeNull();
  expect((await beginSignedBalanceTransfer(actor, input)).state).toBe('ARCHIVED');
  const replacement = await beginSignedBalanceTransfer(actor, { fromOrderId: source.id, toOrderNo: second.orderNo, transferAmount: 30, requestId: label() });
  await expect(restoreRecoveryEntry(actor, archive.id)).rejects.toMatchObject({ status: 409 });
  expect(await db.receipt.findUnique({ where: { id: draft.receiptId } })).toBeNull();
  expect((await db.recoveryEntry.findUniqueOrThrow({ where: { id: archive.id } })).status).toBe('RECOVERABLE');
  await runFinancialTransaction(tx => releaseSignedTransfer(tx, replacement.receiptId, actor.id, 'CANCELLED'));
  await expect(restoreRecoveryEntry(actor, archive.id)).resolves.toMatchObject({ restored: true });
  expect((await beginSignedBalanceTransfer(actor, input)).sessionId).toBe(draft.sessionId);
  expect((await listSignedBalanceTransferSources(actor, source.id)).available).toBe('10.00');
});

test('approved deletion releases the reservation without changing either order or deleting the original', async () => {
  const source = await order();
  const target = await order(100, 0);
  const opening = await beginSignedBalanceTransfer(actor, {
    fromOrderId: source.id, toOrderNo: target.orderNo, transferAmount: 35, requestId: label(),
  });
  const request = await createDeletionRequest({ currentUser: actor, targetType: 'RECEIPT', targetId: opening.receiptId });
  expect((await listSignedBalanceTransferSources(actor, source.id)).available).toBe('15.00');
  await reviewDeletionRequest({ currentUser: actor, action: 'approve', requestId: request.id });
  expect(await db.receipt.findUnique({ where: { id: opening.receiptId } })).toBeNull();
  expect((await db.balanceTransfer.findUniqueOrThrow({ where: { id: opening.transferId } })).state).toBe('CANCELLED');
  expect((await listSignedBalanceTransferSources(actor, source.id)).available).toBe('50.00');
  expect(Number((await db.order.findUniqueOrThrow({ where: { id: target.id } })).orderBalance)).toBe(100);
});
