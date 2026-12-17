import { createDetailRecord, updateDetailRecord } from '@/lib/detail-service';
import { finalizeReceiptGeneratorSession } from '@/lib/receipt-generator-service';
import { readCustomerHistory } from '@/lib/customer-history-service';
import { bindBuyer } from '@/lib/relocation/collection';
import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';
import { decideRelocation } from '@/lib/relocation/service';
import { readBook } from '@/lib/relocation/book';
import { createReceiptRecord } from '@/lib/receipt-service';
import { runFinancialTransaction } from '@/lib/transaction';
import { buyerChoices } from '@/lib/relocation/collection';
import { createReceiptGeneratorSession, changeSigningBuyer } from '@/lib/receipt-generator-service';
import { getReceiptGeneratorSession } from '@/lib/receipt-generator-read-service';

import type { CurrentUser } from '@/lib/request-auth';
import type { Customer } from '@prisma/client';

const run = 'RELOC' + Date.now();
const staff = (key: string, parentId?: string) =>
  db.user.create({
    data: {
      email: run + key + '@example.invalid',
      password: 'synthetic',
      role: 'ADMIN',
      level: parentId ? 2 : 1,
      parentId,
    },
  });
let root: CurrentUser, branch: CurrentUser, other: CurrentUser, a: Customer, b: Customer;
beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!);
  if (
    process.env.MULEDGER_RELIABILITY_ISOLATED !== 'true' ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/muledger_reliability_test'
  )
    throw Error('isolated only');
  root = await staff('root');
  branch = await staff('branch', root.id);
  other = await staff('other', root.id);
  const customer = (mark: string) =>
    db.customer.create({
      data: {
        name: mark,
        mark,
        normalizedMark: mark,
        orderName: mark,
        phone: '',
        city: '',
        ownerId: branch.id,
        createdBy: branch.id,
      },
    });
  a = await customer(run + 'A');
  b = await customer(run + 'B');
});
afterAll(() => db.$disconnect());
async function create(key: string, amount = 7000, allocated = false) {
  const no = run + '-' + key;
  const invoice = await db.invoice.create({ data: { invNo: no, createdBy: branch.id } });
  return db.order.create({
    data: {
      invoiceId: invoice.id,
      orderNo: no,
      amount,
      orderBalance: amount,
      customerId: a.id,
      customerMark: a.mark,
      createdBy: branch.id,
      paymentAllocationMode: allocated,
    },
  });
}
async function prepare(orderId: string, proposal: object, user = root) {
  const req = { orderId, proposal };
  const r = await decideRelocation(user, { ...req, action: 'preview' });
  if (!('revision' in r)) throw Error('no preview');
  return { ...req, action: 'submit', requestId: randomUUID(), revision: r.revision };
}
async function move(orderId: string, proposal: object) {
  const cmd = await prepare(orderId, proposal);
  await decideRelocation(root, cmd);
  return db.orderRelocation.findUniqueOrThrow({ where: { requestId: cmd.requestId } });
}
const part = (amount: number) => ({ kind: 'PART', amount: String(amount), customerId: b.id });
function pay(orderNo: string, usd: number, c: Customer) {
  return createReceiptRecord({
    currentUser: branch,
    mode: 'direct-create',
    payload: {
      orderNo,
      usd,
      receiptNo: randomUUID(),
      isDeposit: false,
      customerId: c.id,
      customerMark: c.mark,
      tel: null,
      date: null,
      invNo: null,
      payer: null,
    },
  });
}

it.each([false, true])('FIFO, revoke only the second tranche; funding=%s', async (allocated) => {
  const o = await create(allocated ? 'V2' : 'LEGACY', 7000, allocated);
  await move(o.id, part(2000));
  const second = await move(o.id, part(1000));
  await move(o.id, part(3000));
  const receipt = (await pay(o.orderNo, 2500, b)).data;
  const before = (await readBook(db, branch, o.id)).view;
  expect(before.shares.map((s) => s.due)).toEqual(['1000.00', '3500.00']);
  const cmd = await prepare(o.id, { kind: 'REVOKE', moveId: second.id });
  const [first, retry] = await Promise.all([decideRelocation(root, cmd), decideRelocation(root, cmd)]);
  expect(retry).toEqual(first);
  const after = (await readBook(db, branch, o.id)).view;
  expect(after.shares.map((s) => s.due)).toEqual(['2000.00', '3000.00']);
  expect((await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } })).usd.toNumber()).toBe(2500);
  if (allocated) {
    expect(await db.prepaymentAllocation.count({ where: { orderId: o.id, state: 'RELEASED', amount: 500 } })).toBe(1);
  } else {
    expect(after.unassigned[0].amount).toBe('500.00');
    await move(o.id, part(1000));
    await decideRelocation(
      root,
      await prepare(o.id, { kind: 'MATCH', customerId: b.id, partId: after.unassigned[0].id }),
    );
    expect((await readBook(db, branch, o.id)).view.due).toBe('4500.00');
  }
});
it('moves only the 500 applied here; never the 1000 on another invoice or 1500 credit', async () => {
  const one = await create('ONE', 1200, true),
    two = await create('TWO', 1200, true),
    deposit = await create('SOURCE');
  const receipt = await db.receipt.create({
    data: { orderId: deposit.id, usd: 3000, customerId: a.id, createdBy: branch.id, isDeposit: true },
  });
  const funding = await db.receiptFunding.create({
    data: {
      receiptId: receipt.id,
      originalReceiptId: receipt.id,
      originalOrderId: deposit.id,
      originalCustomerId: a.id,
      receivedAmount: 3000,
      receiptSnapshot: {},
    },
  });
  const credit = await db.prepaymentCredit.create({ data: { fundingId: funding.id, customerId: a.id, amount: 3000 } });
  for (const [o, amount] of [
    [one, 500],
    [two, 1000],
  ] as const)
    await db.prepaymentAllocation.create({
      data: { creditId: credit.id, fundingId: funding.id, amount, state: 'APPLIED', orderId: o.id },
    });
  const snapshot = () =>
    db.prepaymentCredit.findUnique({ where: { id: credit.id }, include: { allocations: { orderBy: { id: 'asc' } } } });
  const before = await snapshot();
  const m = await move(one.id, { kind: 'PAID', receiptIds: [receipt.id], customerId: b.id });
  expect(m.amount.toNumber()).toBe(500);
  expect((await readBook(db, root, two.id)).view.paid).toBe('1000.00');
  expect(await snapshot()).toEqual(before);
});
it('only reviewers in scope, approval races, payment changes and rollback', async () => {
  const o = await create('RACE');
  const cmd = await prepare(o.id, part(50), branch);
  await decideRelocation(branch, cmd);
  const approve = { action: 'approve', requestId: cmd.requestId };
  await expect(decideRelocation(other, approve)).rejects.toMatchObject({ status: 403 });
  await pay(o.orderNo, 1, a);
  await expect(decideRelocation(branch, approve)).rejects.toMatchObject({ status: 409 });
  await decideRelocation(root, { ...approve, action: 'reject' });
  const retry = await prepare(o.id, part(50), branch);
  await decideRelocation(branch, retry);
  const results = await Promise.allSettled(
    [branch, root].map((user) => decideRelocation(user, { ...approve, requestId: retry.requestId })),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const last = await prepare(o.id, part(10));
  await db.$executeRawUnsafe('RENAME TABLE AuditLog TO RelocationTestUnavailableAudit');
  try {
    await expect(decideRelocation(root, last)).rejects.toMatchObject({ code: 'P2021' });
  } finally {
    await db.$executeRawUnsafe('RENAME TABLE RelocationTestUnavailableAudit TO AuditLog');
  }
  expect(await db.orderRelocationRequest.findUnique({ where: { id: last.requestId } })).toBeNull();
  expect(await db.orderRelocation.count({ where: { orderId: o.id } })).toBe(1);
  await expect(runFinancialTransaction((tx) => tx.order.delete({ where: { id: o.id } }))).rejects.toMatchObject({
    status: 409,
  });
});
it('explicit buyer, selected balance, change invalidates signature and blocks relocation while signing', async () => {
  const o = await create('SIGN');
  await move(o.id, part(900));
  expect(await buyerChoices(db, branch, o.id)).toHaveLength(2);
  const input = { operationId: randomUUID(), orderNo: o.orderNo, usdAmount: 100 };
  await expect(createReceiptGeneratorSession(branch, input)).rejects.toMatchObject({ status: 409 });
  const s = await createReceiptGeneratorSession(branch, { ...input, buyerId: b.id });
  const ticket = (await getReceiptGeneratorSession(branch, s.data.sessionId)).data;
  expect(ticket.layout.balanceBefore).toBe(900);
  expect(ticket.layout.clientName).toContain(b.name);
  const next = await changeSigningBuyer(branch, s.data.sessionId, a.id, ticket.ticketDigest);
  expect(next.data.layout.balanceBefore).toBe(6100);
  expect(next.data.ticketDigest).not.toBe(ticket.ticketDigest);
  const back = await changeSigningBuyer(branch, s.data.sessionId, b.id, next.data.ticketDigest);
  expect(back.data.layout).toEqual(ticket.layout);
  expect(back.data.ticketDigest).not.toBe(ticket.ticketDigest);
  const file = new File(['synthetic'], 'test.png');
  await expect(
    finalizeReceiptGeneratorSession(branch, {
      sessionId: s.data.sessionId,
      receiptId: ticket.receiptId!,
      payerDigest: ticket.ticketDigest,
      receiverDigest: ticket.ticketDigest,
      receiptImage: file,
      payerSignature: file,
      receiverSignature: file,
    }),
  ).rejects.toMatchObject({ status: 409, detail: { reason: 'TICKET_CHANGED' } });
  await expect(prepare(o.id, part(10))).rejects.toMatchObject({ status: 409 });
});
it('keeps the other buyer due even after overpayment', async () => {
  const o = await create('OVER');
  await move(o.id, part(6000));
  await pay(o.orderNo, 7000, b);
  const view = (await readBook(db, branch, o.id)).view;
  expect(view.due).toBe('1000.00');
  expect(view.unassigned[0].amount).toBe('1000.00');
});

it('moves payment ownership without revising originals, receipts, or bank status', async () => {
  const o = await create('WHOLE', 1000);
  const rows = [(await pay(o.orderNo, 100, a)).data, (await pay(o.orderNo, 200, a)).data];
  const ids = rows.map((r) => r.id);
  const originals = () => db.receipt.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
  await runFinancialTransaction((tx) => tx.receipt.update({ where: { id: ids[0] }, data: { status: 'RECEIVED' } }));
  const before = await originals();
  const selected = await move(o.id, { kind: 'PAID', customerId: b.id, receiptIds: ids });
  expect(selected.amount.toNumber()).toBe(300);
  const outstanding = await move(o.id, { kind: 'UNPAID', customerId: b.id });
  expect(outstanding.amount.toNumber()).toBe(700);
  expect((await buyerChoices(db, root, o.id)).map((c) => [c.mark, c.balance])).toEqual([[b.mark, '700.00']]);
  for (const m of [selected, outstanding])
    await decideRelocation(root, await prepare(o.id, { kind: 'REVOKE', moveId: m.id }));
  const full = await move(o.id, { kind: 'ALL', customerId: b.id });
  expect(full.amount.toNumber()).toBe(1000);
  expect(await originals()).toEqual(before);
  expect((await readBook(db, branch, o.id)).view.shares.map((s) => [s.amount, s.paid, s.due])).toEqual([
    ['0.00', '0.00', '0.00'],
    ['1000.00', '300.00', '700.00'],
  ]);
  await expect(prepare(o.id, part(1))).rejects.toMatchObject({ status: 409 });
});
it('a second-level admin can approve their own application, not a changed proposal', async () => {
  const o = await create('APPROVE');
  const cmd = await prepare(o.id, part(100), branch);
  await expect(decideRelocation(branch, { ...cmd, note: 'changed' })).rejects.toMatchObject({ status: 409 });
  expect((await decideRelocation(branch, cmd)).status).toBe('PENDING');
  expect(await db.orderRelocation.count({ where: { orderId: o.id } })).toBe(0);
  expect((await decideRelocation(branch, { action: 'approve', requestId: cmd.requestId })).status).toBe('APPLIED');
  expect(await db.orderRelocation.count({ where: { orderId: o.id } })).toBe(1);
});

it('rejects stale buyers after the final revocation and counts rematched money once', async () => {
  const o = await create('RETURN', 1000);
  const first = await move(o.id, part(400));
  await decideRelocation(root, await prepare(o.id, { kind: 'REVOKE', moveId: first.id }));
  await expect(pay(o.orderNo, 100, b)).rejects.toMatchObject({ status: 409 });
  expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).customerId).toBe(a.id);
  const second = await move(o.id, part(400));
  const receipt = (await pay(o.orderNo, 100, b)).data;
  await decideRelocation(root, await prepare(o.id, { kind: 'REVOKE', moveId: second.id }));
  await expect(pay(o.orderNo, 100, b)).rejects.toMatchObject({ status: 409 });
  const { unassigned } = (await readBook(db, branch, o.id)).view;
  await decideRelocation(root, await prepare(o.id, { kind: 'MATCH', partId: unassigned[0].id, customerId: a.id }));
  for (const [id, paid, cash] of [
    [a.id, 100, 0],
    [b.id, 0, 100],
  ] as const) {
    const history = await readCustomerHistory({ customerId: id, ownerIds: [branch.id] });
    expect(history.data.receipts.find((r) => r.id === receipt.id)).toMatchObject({
      appliedToOrderAmount: paid,
      cashInflowAmount: cash,
    });
  }
  const snap = await db.orderPaymentAttribution.findFirstOrThrow({
    where: { receiptId: receipt.id, kind: 'BALANCE_AFTER' },
  });
  expect(snap.amount.toNumber()).toBe(300);
  await pay(o.orderNo, 1, a);
  expect((await readBook(db, branch, o.id)).view.due).toBe('899.00');
});
it('rejects ambiguous MARK without an explicit buyer ID', async () => {
  const o = await create('MARK', 1000);
  const duplicate = await db.customer.create({
    data: {
      name: 'Different',
      mark: b.mark,
      normalizedMark: b.mark,
      orderName: run + 'X',
      phone: '',
      city: '',
      ownerId: branch.id,
      createdBy: branch.id,
    },
  });
  await move(o.id, part(100));
  await move(o.id, { ...part(100), customerId: duplicate.id });
  await expect(runFinancialTransaction((tx) => bindBuyer(tx, branch, o.id, null, b.mark))).rejects.toMatchObject({
    status: 409,
  });
  const selected = (await pay(o.orderNo, 20, duplicate)).data;
  expect((await readBook(db, branch, o.id)).view.shares.map((s) => s.due)).toEqual(['800.00', '100.00', '80.00']);
  const item = { orderNo: o.orderNo, amount: 20, mark: b.mark };
  const editing = await db.detail.create({ data: { createdBy: branch.id } });
  await expect(
    updateDetailRecord({
      currentUser: branch,
      detailId: editing.id,
      payload: { date: null, items: [{ ...item, receiptId: selected.id }] },
    }),
  ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Verify buyer') });
  expect(await db.detailItem.count({ where: { detailId: editing.id } })).toBe(0);
  const auto = () =>
    createDetailRecord({ currentUser: branch, mode: 'direct-create', payload: { date: null, items: [item] } });
  await expect(auto()).rejects.toMatchObject({ status: 400 });
  const r = (await pay(o.orderNo, 20, b)).data;
  await expect(auto()).rejects.toMatchObject({ status: 400 });
  for (const overrides of [{}, { orderNo: 'WRONG' }, { mark: 'WRONG' }, { amount: 19 }]) {
    await expect(
      createDetailRecord({
        currentUser: branch,
        mode: 'confirm',
        payload: { date: null, agentId: 'mock', items: [{ ...item, ...overrides, matchedReceiptId: selected.id }] },
      }),
    ).rejects.toMatchObject({ status: 400 });
  }
  expect(await db.receipt.count({ where: { orderId: o.id, status: 'SR_Received' } })).toBe(2);
  const payload = { date: null, items: [{ ...item, receiptId: selected.id }] };
  const direct = await createDetailRecord({ currentUser: branch, mode: 'direct-create', payload });
  await updateDetailRecord({ currentUser: branch, detailId: direct.data.id, payload });
  expect(await db.detailItem.count({ where: { detailId: direct.data.id, receiptId: selected.id } })).toBe(1);
  expect((await db.receipt.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('SR_Received');
  expect((await db.receipt.findUniqueOrThrow({ where: { id: selected.id } })).status).toBe('Waiting_SWIFT');
});
it('waits for customer edits before accepting a pending decision', async () => {
  const o = await create('CONCURRENT');
  const cmd = await prepare(o.id, part(100), branch);
  await decideRelocation(branch, cmd);
  let waiting!: Promise<unknown>;
  await db.$transaction(async (tx) => {
    await tx.customer.update({ where: { id: b.id }, data: { name: run + 'Changed' } });
    let settled = false;
    waiting = decideRelocation(root, { action: 'approve', requestId: cmd.requestId })
      .then(
        () => 'unexpected approval',
        (e: { status: number }) => e.status,
      )
      .finally(() => {
        settled = true;
      });
    await new Promise((r) => setTimeout(r, 250));
    expect(settled).toBe(false);
  });
  expect(await waiting).toBe(409);
  expect(await db.orderRelocation.count({ where: { orderId: o.id } })).toBe(0);
  await db.customer.update({ where: { id: b.id }, data: { name: b.name } });
});
