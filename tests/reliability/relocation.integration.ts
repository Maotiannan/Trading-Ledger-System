import {
  listPrepaymentCredits,
  searchTransferTargets,
  transferPrepayment,
} from '@/lib/prepayments/transfers';
import { updateInvoiceOrder } from '@/lib/invoice-service';
import { createDetailRecord, updateDetailRecord } from '@/lib/detail-service';
import { finalizeReceiptGeneratorSession } from '@/lib/receipt-generator-service';
import { readCustomerHistory } from '@/lib/customer-history-service';
import { bindBuyer } from '@/lib/relocation/collection';
import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';
import { decideRelocation, relocationInbox } from '@/lib/relocation/service';
import { readBook } from '@/lib/relocation/book';
import { returnHistory } from '@/lib/relocation/return-history';
import { loadDepositPool } from '@/lib/prepayments/pool-read-service';
import { createReceiptRecord } from '@/lib/receipt-service';
import { runFinancialTransaction } from '@/lib/transaction';
import { buyerChoices } from '@/lib/relocation/collection';
import { createReceiptGeneratorSession, changeSigningBuyer } from '@/lib/receipt-generator-service';
import { getReceiptGeneratorSession } from '@/lib/receipt-generator-read-service';

import type { CurrentUser } from '@/lib/request-auth';
import type { Customer } from '@prisma/client';

const run = 'RELOC' + Date.now();
let failDecisionAudit = false;
jest.mock('@/lib/audit', () => {
  const actual = jest.requireActual('@/lib/audit');
  return {
    ...actual,
    recordAuditEventInTransaction: (tx: unknown, event: { action: string }) => {
      if (failDecisionAudit && event.action === 'ORDER_RELOCATION') throw Error('synthetic audit fault');
      return actual.recordAuditEventInTransaction(tx, event);
    },
  };
});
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
  // The MySQL runner builds from the datamodel instead of replaying the mutex seed migration.
  await db.prepaymentMutex.upsert({ where: { id: 'ledger' }, create: { id: 'ledger' }, update: {} });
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
    expect(
      await db.prepaymentAllocation.count({ where: { orderId: o.id, state: 'RELEASED', amount: 500 } }),
    ).toBe(1);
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
  const credit = await db.prepaymentCredit.create({
    data: { fundingId: funding.id, customerId: a.id, amount: 3000 },
  });
  for (const [o, amount] of [
    [one, 500],
    [two, 1000],
  ] as const)
    await db.prepaymentAllocation.create({
      data: { creditId: credit.id, fundingId: funding.id, amount, state: 'APPLIED', orderId: o.id },
    });
  const snapshot = () =>
    db.prepaymentCredit.findUnique({
      where: { id: credit.id },
      include: { allocations: { orderBy: { id: 'asc' } } },
    });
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
  await review(cmd.requestId, 'reject');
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
  expect(await db.orderRelocation.count({ where: { orderId: o.id, revokedAt: null } })).toBe(1);
  expect(await db.orderRelocation.count({ where: { orderId: o.id, revokedAt: { not: null } } })).toBe(1);
  await expect(
    runFinancialTransaction((tx) => tx.order.delete({ where: { id: o.id } })),
  ).rejects.toMatchObject({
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
  await runFinancialTransaction((tx) =>
    tx.receipt.update({ where: { id: ids[0] }, data: { status: 'RECEIVED' } }),
  );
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
  expect(await db.orderRelocation.findUnique({ where: { requestId: cmd.requestId } })).toMatchObject({
    pendingMode: 'PART',
  });
  expect((await decideRelocation(branch, { action: 'approve', requestId: cmd.requestId })).status).toBe(
    'APPLIED',
  );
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
  await decideRelocation(
    root,
    await prepare(o.id, { kind: 'MATCH', partId: unassigned[0].id, customerId: a.id }),
  );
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
  await expect(
    runFinancialTransaction((tx) => bindBuyer(tx, branch, o.id, null, b.mark)),
  ).rejects.toMatchObject({
    status: 409,
  });
  const selected = (await pay(o.orderNo, 20, duplicate)).data;
  expect((await readBook(db, branch, o.id)).view.shares.map((s) => s.due)).toEqual([
    '800.00',
    '100.00',
    '80.00',
  ]);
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
    createDetailRecord({
      currentUser: branch,
      mode: 'direct-create',
      payload: { date: null, items: [item] },
    });
  await expect(auto()).rejects.toMatchObject({ status: 400 });
  const r = (await pay(o.orderNo, 20, b)).data;
  await expect(auto()).rejects.toMatchObject({ status: 400 });
  for (const overrides of [{}, { orderNo: 'WRONG' }, { mark: 'WRONG' }, { amount: 19 }]) {
    await expect(
      createDetailRecord({
        currentUser: branch,
        mode: 'confirm',
        payload: {
          date: null,
          agentId: 'mock',
          items: [{ ...item, ...overrides, matchedReceiptId: selected.id }],
        },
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
  expect(await db.orderRelocation.findUnique({ where: { requestId: cmd.requestId } })).toMatchObject({
    pendingMode: 'PART',
  });
  await db.customer.update({ where: { id: b.id }, data: { name: b.name } });
});

async function submitPending(orderId: string, proposal: object) {
  const cmd = await prepare(orderId, proposal, branch);
  await decideRelocation(branch, cmd);
  return cmd.requestId;
}
async function latest(requestId: string) {
  const row = (await relocationInbox(root)).find((r) => r.requestId === requestId);
  if (!row) throw Error('missing request');
  return row;
}
async function review(requestId: string, action = 'approve', assignments: Record<string, string> = {}) {
  const { reviewRevision } = await latest(requestId);
  return decideRelocation(root, { action, requestId, reviewRevision, assignments });
}
it.each([false, true])(
  'pending remaining transfer, payment during review, stale preview and idempotent approval, allocated=%s',
  async (allocated) => {
    const o = await create('LIVE' + allocated, 30000, allocated);
    await pay(o.orderNo, 10000, a);
    const requestId = await submitPending(o.id, { kind: 'UNPAID', customerId: b.id });
    expect((await buyerChoices(db, branch, o.id)).map((c) => c.id)).toEqual([b.id]);
    await expect(pay(o.orderNo, 7, a)).rejects.toMatchObject({ status: 409 });
    const old = await latest(requestId);
    const receipt = (await pay(o.orderNo, 2000, b)).data;
    await expect(
      decideRelocation(root, { action: 'approve', requestId, reviewRevision: old.reviewRevision }),
    ).rejects.toMatchObject({ status: 409 });
    const fresh = await latest(requestId);
    expect(fresh.currentDue).toBe('18000.00');
    const cmd = { action: 'approve', requestId, reviewRevision: fresh.reviewRevision };
    await Promise.all([decideRelocation(root, cmd), decideRelocation(root, cmd)]);
    expect((await readBook(db, root, o.id)).view.shares.map((s) => [s.amount, s.paid, s.due])).toEqual([
      ['10000.00', '10000.00', '0.00'],
      ['20000.00', '2000.00', '18000.00'],
    ]);
    expect(await db.orderPaymentAttribution.count({ where: { receiptId: receipt.id, closedAt: null } })).toBe(
      1,
    );
  },
);
it.each([false, true])(
  'pending rejection deposits only its own receipts once; explicit reuse after approval %s',
  async (allocated) => {
    const o = await create('BACK' + allocated, 30000, allocated);
    const first = await submitPending(o.id, part(10000));
    await expect(prepare(o.id, part(21000), branch)).rejects.toMatchObject({ status: 409 });
    const c = await db.customer.create({
      data: {
        name: o.orderNo,
        orderName: o.orderNo,
        mark: o.orderNo,
        normalizedMark: o.orderNo,
        phone: '',
        city: '',
        ownerId: branch.id,
        createdBy: branch.id,
      },
    });
    const next = await submitPending(o.id, { kind: 'UNPAID', customerId: c.id });
    const origin = await readCustomerHistory({
      customerId: a.id,
      ownerIds: [branch.id],
      orderWhere: { id: o.id },
    });
    expect(origin.data.orders.find((row) => row.id === o.id)).toMatchObject({
      amount: 0,
      outstanding: 0,
      pending: true,
      transferredOut: true,
    });
    const paid = (await pay(o.orderNo, 2000, b)).data;
    await review(first, 'reject');
    await review(next);
    const book = await readBook(db, root, o.id);
    expect(book.view.shares.map((s) => s.due)).toEqual(['10000.00', '20000.00']);
    expect(book.view.unassigned).toEqual([]);
    const credit = (await listPrepaymentCredits(root)).credits.find((c) => c.receiptId === paid.id)!;
    expect(credit).toMatchObject({ customerId: b.id, availableAmount: '2000.00' });
    const again = await submitPending(o.id, part(10000));
    const match = {
      creditId: credit.creditId,
      requestId: randomUUID(),
      targetBinding: { type: 'LEDGER_ORDER', id: o.id },
      targetCustomerId: b.id,
      expectedRevision: credit.revision,
      amount: '2000.00',
      reason: 'explicit reuse',
    };
    await expect(transferPrepayment(root, match)).rejects.toThrow(/Pending transfers/);
    await review(again);
    await transferPrepayment(root, match);
    expect((await readBook(db, root, o.id)).view.due).toBe('28000.00');
  },
);
it('reviewer moves a new payment to the partial buyer without rewriting the payer', async () => {
  const o = await create('REVIEW', 20000);
  const id = await submitPending(o.id, part(8000));
  const r = (await pay(o.orderNo, 2000, a)).data;
  await review(id, 'approve', { [r.id]: b.id });
  expect((await readBook(db, root, o.id)).view.shares.map((s) => s.due)).toEqual(['12000.00', '6000.00']);
  expect((await db.receipt.findUniqueOrThrow({ where: { id: r.id } })).customerId).toBe(a.id);
});

it.each([false, true])(
  'reprice full to below current payment without losing surplus, allocated=%s',
  async (allocated) => {
    const o = await create('REPRICE' + allocated, 20000, allocated);
    const requestId = await submitPending(o.id, part(20000));
    await pay(o.orderNo, 15000, b);
    const reprice = (amount: number) => updateInvoiceOrder(root, { orderId: o.id, customerId: a.id, amount });
    await reprice(23000);
    expect((await latest(requestId)).amount).toBe('23000.00');
    await reprice(13000);
    expect(await latest(requestId)).toMatchObject({
      amount: '13000.00',
      applied: '13000.00',
      currentDue: '0.00',
    });
    await review(requestId);
    const book = await readBook(db, root, o.id);
    expect(book.view.paid).toBe('13000.00');
    if (allocated) {
      const row = book.order.paymentAllocations[0];
      expect(row.credit.customerId).toBe(b.id);
      expect(row.credit.amount.minus(row.amount).toNumber()).toBe(2000);
    } else
      expect(book.view.unassigned).toEqual([
        expect.objectContaining({ kind: 'EXCESS', mark: b.mark, amount: '2000.00' }),
      ]);
  },
);
it('rechecks a partial price change, requires a new request only if no longer covered', async () => {
  const o = await create('SHORT', 20000);
  const requestId = await submitPending(o.id, part(8000));
  const reprice = (amount: number) => updateInvoiceOrder(root, { orderId: o.id, customerId: a.id, amount });
  await reprice(18000);
  expect(await latest(requestId)).toMatchObject({ amount: '8000.00', hold: null, changed: true });
  await reprice(7000);
  expect(await latest(requestId)).toMatchObject({ hold: 'INSUFFICIENT' });
  await expect(review(requestId)).rejects.toMatchObject({ status: 409 });
  await review(requestId, 'reject');
  expect((await readBook(db, root, o.id)).view.due).toBe('7000.00');
});

it('uses buyer credit only on an approved portion; returns funds on revoke', async () => {
  const o = await create('CREDIT', 20000, true);
  const deposit = await create('CREDITPOOL');
  const r = await db.receipt.create({
    data: { orderId: deposit.id, usd: 3000, customerId: b.id, createdBy: branch.id, isDeposit: true },
  });
  const f = await db.receiptFunding.create({
    data: {
      receiptId: r.id,
      originalReceiptId: r.id,
      originalOrderId: deposit.id,
      originalCustomerId: b.id,
      receivedAmount: 3000,
      receiptSnapshot: {},
    },
  });
  const credit = await db.prepaymentCredit.create({
    data: { fundingId: f.id, customerId: b.id, amount: 3000 },
  });
  const requestId = await submitPending(o.id, part(1000));
  const cmd = {
    creditId: credit.id,
    requestId: randomUUID(),
    targetBinding: { type: 'LEDGER_ORDER', id: o.id },
    targetCustomerId: b.id,
    expectedRevision: (await listPrepaymentCredits(root)).credits.find((c) => c.creditId === credit.id)!
      .revision,
    amount: '700.00',
    reason: 'test',
  };
  await expect(transferPrepayment(root, cmd)).rejects.toThrow(/Pending transfers/);
  await review(requestId);
  const second = await submitPending(o.id, part(2000));
  expect((await searchTransferTargets(root, o.orderNo)).targets.map((t) => t.customerId)).toContain(b.id);
  await expect(transferPrepayment(root, { ...cmd, amount: '1000.01' })).rejects.toThrow(/Pending transfers/);
  const result = await transferPrepayment(root, cmd);
  expect(await transferPrepayment(root, cmd)).toEqual(result);
  expect((await latest(second)).applied).toBe('0.00');
  const book = await readBook(db, root, o.id);
  expect(book.view.paid).toBe('700.00');
  const m = book.order.relocations.find((x) => x.requestId === requestId)!;
  await decideRelocation(root, await prepare(o.id, { kind: 'REVOKE', moveId: m.id }));
  expect((await readBook(db, root, o.id)).view.paid).toBe('0.00');
  expect(await db.prepaymentAllocation.count({ where: { fundingId: f.id, state: 'APPLIED' } })).toBe(0);
});
it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])('pre-upgrade payment returns to the buyer, funding=%s reject=%s', async (funding, reject) => {
  const o = await create('OLD' + funding + reject, 18981.13, funding);
  const plan = { kind: 'UNPAID', customerId: b.id };
  const prev = await decideRelocation(branch, { orderId: o.id, proposal: plan, action: 'preview' });
  if (!('revision' in prev)) throw Error('no preview');
  const req = await db.orderRelocationRequest.create({
    data: {
      id: randomUUID(),
      orderId: o.id,
      proposal: { proposal: plan, note: '' },
      revision: prev.revision,
      preview: prev.preview,
      status: 'PENDING',
      requesterId: branch.id,
      createdAt: new Date(Date.now() - 30000),
    },
  });
  const receipt = (await pay(o.orderNo, 2000, a)).data;
  const state = await latest(req.id);
  expect(state).toMatchObject({
    legacy: true,
    currentDue: '16981.13',
    entries: [{ uncertain: true, editable: true }],
  });
  expect(state).toMatchObject({ returnCount: 0, returned: '0.00' });
  await expect(review(req.id, reject ? 'reject' : 'approve')).rejects.toMatchObject({ status: 409 });
  if (reject) {
    await review(req.id, 'reject', { [receipt.id]: b.id });
    expect((await readBook(db, root, o.id)).view).toMatchObject({ due: '18981.13', unassigned: [] });
    expect((await listPrepaymentCredits(root)).credits.filter((c) => c.receiptId === receipt.id)).toEqual([
      expect.objectContaining({ customerId: b.id, availableAmount: '2000.00', reservedAmount: '0.00' }),
    ]);
    expect((await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } })).customerId).toBe(a.id);
    return;
  } else {
    await review(req.id, 'approve', { [receipt.id]: b.id });
    expect((await readBook(db, root, o.id)).view.shares[1]).toMatchObject({
      paid: '2000.00',
      due: '16981.13',
    });
    const m = await db.orderRelocation.findUniqueOrThrow({ where: { requestId: req.id } });
    await decideRelocation(root, await prepare(o.id, { kind: 'REVOKE', moveId: m.id }));
  }
  const after = await readBook(db, root, o.id);
  expect(after.view).toMatchObject({
    due: '18981.13',
    unassigned: [{ amount: '2000.00', customerId: b.id }],
  });
  const reopened = await move(o.id, plan);
  await decideRelocation(
    root,
    await prepare(o.id, { kind: 'MATCH', partId: after.view.unassigned[0].id, customerId: b.id }),
  );
  expect((await readBook(db, root, o.id)).view.due).toBe('16981.13');
  await decideRelocation(root, await prepare(o.id, { kind: 'REVOKE', moveId: reopened.id }));
  expect((await readBook(db, root, o.id)).view).toMatchObject({
    due: '18981.13',
    unassigned: [{ amount: '2000.00', customerId: b.id, kind: 'PENDING_RETURN' }],
  });
  expect((await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } })).customerId).toBe(a.id);
});
it.each(['approve', 'reject'])(
  'honors the confirmed original payer on an ambiguous historical ALL request: %s',
  async (action) => {
    const o = await create('OLD-ALL-' + action);
    const plan = { kind: 'ALL', customerId: b.id };
    const prev = await decideRelocation(branch, { orderId: o.id, proposal: plan, action: 'preview' });
    if (!('revision' in prev)) throw Error('no preview');
    const req = await db.orderRelocationRequest.create({
      data: {
        id: randomUUID(),
        orderId: o.id,
        proposal: { proposal: plan, note: '' },
        revision: prev.revision,
        preview: prev.preview,
        status: 'PENDING',
        requesterId: branch.id,
        createdAt: new Date(Date.now() - 30000),
      },
    });
    await move(o.id, part(1000));
    const receipt = (await pay(o.orderNo, 2000, a)).data;
    expect(await latest(req.id)).toMatchObject({
      returned: '0.00',
      entries: [{ id: receipt.id, uncertain: true, editable: true }],
    });
    await expect(review(req.id, action)).rejects.toMatchObject({ status: 409 });
    await review(req.id, action, { [receipt.id]: a.id });
    const book = await readBook(db, root, o.id);
    expect(book.view.unassigned).toEqual([]);
    expect(book.view.shares[0]).toMatchObject({
      paid: '2000.00',
      due: action === 'approve' ? '0.00' : '4000.00',
    });
    expect(book.view.shares[1].paid).toBe('0.00');
  },
);
it('reroutes disabled requester to a qualified administrator, preserves authorship, settles approve/reject once', async () => {
  const o = await create('ROUTE');
  const id = await submitPending(o.id, part(100));
  await db.user.update({ where: { id: branch.id }, data: { disabledAt: new Date() } });
  try {
    const row = await latest(id);
    expect(row).toMatchObject({ ownerChanged: true, canReview: true });
    expect((await relocationInbox(other)).some((r) => r.requestId === id)).toBe(false);
    const results = await Promise.allSettled(
      ['reject', 'approve'].map((action) =>
        decideRelocation(root, { action, requestId: id, reviewRevision: row.reviewRevision }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.orderRelocationRequest.findUnique({ where: { id } })).toMatchObject({
      requesterId: branch.id,
      reviewerId: root.id,
    });
  } finally {
    await db.user.update({ where: { id: branch.id }, data: { disabledAt: null } });
  }
});

it.each(['direct-create', 'confirm'] as const)(
  'deduplicates %s with a blank receipt number inside the audit transaction',
  async (mode) => {
    const o = await create('RETRY' + mode, 8000);
    await submitPending(o.id, part(8000));
    const createPayment = (operationId?: string, usd = 2000) =>
      createReceiptRecord({
        mode,
        operationId,
        currentUser: branch,
        payload: {
          receiptNo: null,
          date: null,
          tel: null,
          usd,
          orderNo: o.orderNo,
          invNo: null,
          payer: null,
          customerId: b.id,
          customerMark: b.mark,
          isDeposit: false,
        },
      });
    await db.$executeRawUnsafe('RENAME TABLE AuditLog TO RelocationTestUnavailableAudit');
    try {
      await expect(createPayment()).rejects.toMatchObject({ code: 'P2021' });
    } finally {
      await db.$executeRawUnsafe('RENAME TABLE RelocationTestUnavailableAudit TO AuditLog');
    }
    expect(await db.receipt.count({ where: { orderId: o.id } })).toBe(0);
    const key = randomUUID();
    const [first, next] = await Promise.all([createPayment(key), createPayment(key)]);
    expect(next.data.id).toBe(first.data.id);
    expect((await createPayment(key)).data.id).toBe(first.data.id);
    await expect(createPayment(key, 100)).rejects.toMatchObject({ status: 409 });
    expect(await db.receipt.count({ where: { orderId: o.id } })).toBe(1);
    expect(await db.auditLog.count({ where: { targetId: first.data.id, action: 'RECEIPT_CREATE' } })).toBe(1);
    expect((await readBook(db, root, o.id)).view.due).toBe('6000.00');
  },
);
it('refreshes a revoke decision after another payment and binds the displayed result', async () => {
  const o = await create('REVOKE-LIVE', 8000);
  const m = await move(o.id, part(8000));
  const id = await submitPending(o.id, { kind: 'REVOKE', moveId: m.id });
  const old = await latest(id);
  const receipt = (await pay(o.orderNo, 2000, b)).data;
  await expect(
    decideRelocation(root, { action: 'approve', requestId: id, reviewRevision: old.reviewRevision }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await latest(id)).execution).toMatchObject({
    paid: '2000.00',
    returned: '2000.00',
    receipts: [receipt.receiptNo],
    after: '8000.00',
    targetAfter: '0.00',
  });
  await review(id);
  expect((await readBook(db, root, o.id)).view.unassigned[0].amount).toBe('2000.00');
});
it.each([false, true])('old ticket names the proposed buyer, changed label=%s', async (drift) => {
  const o = await create('OLD-B' + drift);
  const plan = { kind: 'UNPAID', customerId: b.id };
  const prev = await decideRelocation(branch, { orderId: o.id, proposal: plan, action: 'preview' });
  if (!('revision' in prev)) throw Error('no preview');
  const req = await db.orderRelocationRequest.create({
    data: {
      id: randomUUID(),
      orderId: o.id,
      proposal: { proposal: plan, note: '' },
      revision: prev.revision,
      preview: prev.preview,
      status: 'PENDING',
      requesterId: branch.id,
      createdAt: new Date(Date.now() - 30000),
    },
  });
  const receipt = await db.receipt.create({
    data: {
      orderNo: o.orderNo,
      orderId: o.id,
      receiptNo: randomUUID(),
      usd: 500,
      customerId: b.id,
      createdBy: branch.id,
    },
  });
  expect(await latest(req.id)).toMatchObject({ hold: null, entries: [{ id: receipt.id, defaultId: b.id }] });
  if (drift) {
    await db.order.update({ where: { id: o.id }, data: { orderNo: o.orderNo + '-NEW' } });
    expect(await latest(req.id)).toMatchObject({ hold: 'IDENTITY', canReject: true, returned: '500.00' });
    await expect(review(req.id)).rejects.toMatchObject({ status: 409 });
    await review(req.id, 'reject');
    expect((await listPrepaymentCredits(root)).credits.find((c) => c.receiptId === receipt.id)).toMatchObject(
      { customerId: b.id, availableAmount: '500.00' },
    );
    return;
  }
  await review(req.id);
  expect((await readBook(db, root, o.id)).view.shares[1]).toMatchObject({ due: '6500.00', paid: '500.00' });
});
it('keeps payment conflicts in the authorized inbox until resolved', async () => {
  const o = await create('CONFLICT');
  const requestId = await submitPending(o.id, part(4000));
  const r = await db.receipt.create({
    data: {
      orderNo: o.orderNo,
      orderId: o.id,
      receiptNo: randomUUID(),
      usd: 500,
      customerId: b.id,
      createdBy: branch.id,
    },
  });
  expect(await latest(requestId)).toMatchObject({
    hold: 'OWNERSHIP',
    problemReceipts: [r.receiptNo],
    canReject: false,
  });
  await expect(review(requestId, 'reject')).rejects.toMatchObject({ status: 409 });
  expect((await relocationInbox(other)).some((row) => row.requestId === requestId)).toBe(false);
  await expect(review(requestId)).rejects.toMatchObject({ status: 409 });
  await db.receipt.update({ where: { id: r.id }, data: { customerId: a.id } });
  expect((await latest(requestId)).hold).toBeNull();
  await review(requestId);
});

it.each([false, true])(
  'reject credits only the waiting buyer once without a second transfer, allocated=%s',
  async (allocated) => {
    const o = await create('NO-REOPEN' + allocated, 10000, allocated);
    const old = await create('OLDER' + allocated, 5000);
    await db.order.update({ where: { id: old.id }, data: { customerId: b.id, customerMark: b.mark } });
    const requestId = await submitPending(o.id, { kind: 'UNPAID', customerId: b.id });
    const r = (await pay(o.orderNo, 3000, b)).data;
    const signed = await db.receiptGeneratorSession.create({
      data: {
        receiptId: r.id,
        receiptNo: r.receiptNo!,
        orderNo: o.orderNo,
        customerId: b.id,
        usd: 3000,
        createdBy: branch.id,
        payerSignatureUrl: 'synthetic-payer',
        receiverSignatureUrl: 'synthetic-receiver',
        finalImageUrl: 'synthetic-final',
        status: 'FINALIZED',
      },
    });
    const receipt = () => db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    const original = await receipt();
    const cmd = { requestId, action: 'reject', reviewRevision: (await latest(requestId)).reviewRevision };
    const attempts = await Promise.allSettled([root, branch].map((actor) => decideRelocation(actor, cmd)));
    expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const winner = attempts[0].status === 'fulfilled' ? root : branch;
    expect(await decideRelocation(winner, cmd)).toMatchObject({ status: 'REJECTED' });
    expect(await receipt()).toEqual(original);
    expect((await readBook(db, root, o.id)).view.shares.map((s) => [s.customerId, s.due])).toEqual([
      [a.id, '10000.00'],
    ]);
    expect((await readBook(db, root, old.id)).view.due).toBe('5000.00');
    const credits = async () =>
      (await listPrepaymentCredits(root)).credits.filter((c) => c.receiptId === r.id);
    expect(await credits()).toEqual([
      expect.objectContaining({ customerId: b.id, availableAmount: '3000.00', reservedAmount: '0.00' }),
    ]);
    expect((await readBook(db, root, o.id)).view.unassigned).toEqual([]);
    const [credit] = await credits();
    await expect(
      runFinancialTransaction((tx) => tx.receipt.delete({ where: { id: r.id } })),
    ).rejects.toMatchObject({ status: 409 });
    const apply = {
      creditId: credit.creditId,
      requestId: randomUUID(),
      targetBinding: { type: 'LEDGER_ORDER', id: old.id },
      targetCustomerId: b.id,
      expectedRevision: credit.revision,
      amount: '500.00',
      reason: 'explicit reuse',
    };
    await expect(transferPrepayment({ ...branch, role: 'SALES' }, apply)).rejects.toMatchObject({
      status: 403,
    });
    await expect(transferPrepayment(other, apply)).rejects.toMatchObject({ status: 403 });
    const result = await transferPrepayment(root, apply);
    expect(await transferPrepayment(root, apply)).toEqual(result);
    expect((await readBook(db, root, old.id)).view.due).toBe('4500.00');
    expect((await credits()).find((c) => c.creditId === credit.creditId)?.availableAmount).toBe('2500.00');
    expect((await returnHistory([credit.creditId], [other.id])).size).toBe(0);
    expect(
      (await loadDepositPool(root, [branch.id])).rows.find((c) => c.creditId === credit.creditId),
    ).toMatchObject({
      availableAmount: '2500.00',
      returnEvent: { amount: '3000.00', transferred: '500.00', orders: [old.orderNo] },
    });
    expect(await receipt()).toEqual(original);
    expect(await db.receiptGeneratorSession.findUnique({ where: { id: signed.id } })).toEqual(signed);
    expect(await db.receipt.count({ where: { orderId: o.id } })).toBe(1);
    expect(await db.orderPaymentAttribution.count({ where: { receiptId: r.id, kind: 'POOL_RETURN' } })).toBe(
      1,
    );
  },
);

it.each(['UNPAID', 'PART'])('cannot approve a zero share after repricing: %s', async (kind) => {
  const o = await create('ZERO' + kind, 1000);
  await pay(o.orderNo, 600, a);
  const requestId = await submitPending(o.id, kind === 'PART' ? part(400) : { kind, customerId: b.id });
  await updateInvoiceOrder(root, { orderId: o.id, customerId: a.id, amount: 600 });
  await expect(review(requestId)).rejects.toMatchObject({ status: 409 });
  await review(requestId, 'reject');
  expect(await db.orderRelocation.count({ where: { orderId: o.id, revokedAt: null } })).toBe(0);
});

it.each([false, true])(
  'same receipt across two waiting portions, receipt surplus and parallel partial decisions: %s',
  async (allocated) => {
    const o = await create('PARA' + allocated, 10000, allocated);
    const first = await submitPending(o.id, part(1000));
    const second = await submitPending(o.id, part(2000));
    const payment = (await pay(o.orderNo, 3500, b)).data;
    const available = async () =>
      (await listPrepaymentCredits(root)).credits
        .filter((c) => c.receiptId === payment.id)
        .reduce((sum, c) => sum + Number(c.availableAmount), 0);
    const stale = await latest(second);
    await review(first, 'reject');
    expect(await available()).toBe(allocated ? 1500 : 1000);
    expect((await latest(second)).applied).toBe('2000.00');
    await expect(
      decideRelocation(root, { requestId: second, action: 'reject', reviewRevision: stale.reviewRevision }),
    ).rejects.toMatchObject({ status: 409 });
    await review(second, 'reject');
    expect(await available()).toBe(3500);
    expect((await readBook(db, root, o.id)).view).toMatchObject({ due: '10000.00', unassigned: [] });
    expect(
      await db.prepaymentAllocation.count({
        where: { funding: { receiptId: payment.id }, state: { in: ['RESERVED', 'APPLIED'] } },
      }),
    ).toBe(0);
  },
);

it.each([false, true])(
  'no inheritance refund, only fresh payments; audit failure rolls back before retry: %s',
  async (allocated) => {
    const o = await create('FRESH' + allocated, 10000, allocated);
    const old = (await pay(o.orderNo, 500, a)).data;
    const id = await submitPending(o.id, { kind: 'ALL', customerId: b.id });
    const payments = [(await pay(o.orderNo, 500, b)).data, (await pay(o.orderNo, 1000, b)).data];
    const preview = await latest(id);
    expect(preview).toMatchObject({ returned: '1500.00', returnCount: 2 });
    const cmd = { action: 'reject', requestId: id, reviewRevision: preview.reviewRevision };
    const pool = async () =>
      (await listPrepaymentCredits(root)).credits
        .filter((c) => payments.some((p) => p.id === c.receiptId))
        .reduce((sum, c) => sum + Number(c.availableAmount), 0);
    failDecisionAudit = true;
    try {
      await expect(decideRelocation(root, cmd)).rejects.toThrow(/synthetic audit fault/);
    } finally {
      failDecisionAudit = false;
    }
    expect(await pool()).toBe(0);
    expect(await latest(id)).toMatchObject({ reviewRevision: preview.reviewRevision });
    await decideRelocation(root, cmd);
    expect(await pool()).toBe(1500);
    expect((await readBook(db, root, o.id)).view.shares).toMatchObject([
      { customerId: a.id, paid: '500.00', due: '9500.00' },
    ]);
    expect(
      await db.orderPaymentAttribution.count({ where: { receiptId: old.id, kind: 'POOL_RETURN' } }),
    ).toBe(0);
  },
);

it.each([false, true])(
  'repriced paid portion goes to zero; close without stranding excess: %s',
  async (allocated) => {
    const o = await create('PRICE-ZERO' + allocated, 1000, allocated);
    await pay(o.orderNo, 600, a);
    const id = await submitPending(o.id, part(400));
    const payment = (await pay(o.orderNo, 300, b)).data;
    await updateInvoiceOrder(root, { orderId: o.id, customerId: a.id, amount: 600 });
    expect(await latest(id)).toMatchObject({
      hold: 'ZERO',
      canReject: true,
      returned: allocated ? '0.00' : '300.00',
      releasedAtReprice: allocated ? '300.00' : '0.00',
    });
    await expect(review(id)).rejects.toMatchObject({ status: 409 });
    await review(id, 'reject');
    expect((await listPrepaymentCredits(root)).credits.filter((c) => c.receiptId === payment.id)).toEqual([
      expect.objectContaining({ customerId: b.id, availableAmount: '300.00' }),
    ]);
    expect((await readBook(db, root, o.id)).view).toMatchObject({ due: '0.00', unassigned: [] });
  },
);

it('label drift blocks approval but fixed request, order and customer IDs allow a verified rejection', async () => {
  const o = await create('DRIFT');
  const id = await submitPending(o.id, part(1000));
  await pay(o.orderNo, 200, b);
  const before = await latest(id);
  await db.order.update({ where: { id: o.id }, data: { orderNo: o.orderNo + '-2' } });
  expect(await latest(id)).toMatchObject({ hold: 'IDENTITY', canReject: true, orderNo: o.orderNo + '-2' });
  await expect(
    decideRelocation(root, { action: 'reject', requestId: id, reviewRevision: before.reviewRevision }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(review(id)).rejects.toMatchObject({ status: 409 });
  await review(id, 'reject');
  expect(await db.orderRelocationRequest.findUnique({ where: { id } })).toMatchObject({
    requesterId: branch.id,
    reviewerId: root.id,
    status: 'REJECTED',
  });
});
