/** @jest-environment node */
import { Prisma } from '@prisma/client';
import type { CurrentUser } from '@/lib/request-auth';
import { invoicePayloadHash } from './mucont-invoice-contract';
import { readGroupFinance } from './mucont-finance-trace';

jest.mock('@/lib/db', () => ({ db: { $transaction: (fn: (tx: unknown) => unknown) => fn(mockTx) } }));
jest.mock('@/lib/user-hierarchy', () => ({ getHierarchyScope: () => ({ ownerVisibleIds: new Set(['branch']) }) }));
const user = { id: 'branch' } as CurrentUser;
const key = { invoiceBatchId: 'b1', billingGroupId: 'g1', generationId: 'gen9', publicationSequence: 9 };
const { billingGroupId, ...publication } = key;
const snapshot = { ...publication, schemaVersion: 1, source: 'MUCONT', generatedAt: '2026-12-01T00:00:00Z', documentVersion: 5,
  invoiceNo: 'INV', invoiceTotal: '100.00', currency: 'USD', customers: [{ billingGroupId, muledgerCustomerId: 'c',
    customerSnapshot: { name: 'C', mark: 'C', phone: null, city: null }, orderRefs: [{ sourceOrderNo: 'O', displayOrderNo: 'O' }],
    goodsAmount: '100.00', totalAmount: '100.00', adjustmentAmount: '0.00', freightAmount: '0.00' }] };
const record = { ...publication, result: 'APPLIED', snapshot, payloadHash: invoicePayloadHash(snapshot) };
const order = { id: 'o', invoiceId: 'i', customerId: 'c', invoice: {}, amount: new Prisma.Decimal(100), receipts: [], paymentAllocations: [] };
const mockTx = {
  mucontInvoiceGroup: { findUnique: jest.fn().mockResolvedValue({ ...key, orderId: 'o', customerId: 'c', source: { ...publication, invoiceId: 'i' } }) },
  order: { findFirst: jest.fn().mockResolvedValue(order) },
  mucontInvoiceGeneration: { findUnique: jest.fn().mockResolvedValue(record) },
};
it('distinguishes verified zero payments from absent, denied, stale and offline facts', async () => {
  expect(await readGroupFinance({...user,ledgerAccess:false},key)).toEqual({status:'forbidden'});
  expect(await readGroupFinance(null, key)).toEqual({ status: 'forbidden' });
  mockTx.mucontInvoiceGroup.findUnique.mockResolvedValueOnce(null);
  expect(await readGroupFinance(user, key)).toEqual({ status: 'not_found' });
  mockTx.order.findFirst.mockResolvedValueOnce(null);
  expect(await readGroupFinance(user, key)).toEqual({ status: 'forbidden' });
  expect(mockTx.order.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'o', OR: expect.any(Array), invoice: { OR: expect.any(Array) } });
  expect(await readGroupFinance(user, { ...key, publicationSequence: 8 })).toEqual({ status: 'stale' });
  mockTx.order.findFirst.mockRejectedValueOnce(new Error('offline'));
  expect(await readGroupFinance(user, key)).toEqual({ status: 'unavailable' });
  expect(await readGroupFinance(user, key)).toMatchObject({ status: 'available', receivedCents: 0, outstandingCents: 10000 });
});
it('keeps the non-cash adjustment separate from actual cash in the internal finance projection',async()=>{
  mockTx.order.findFirst.mockResolvedValueOnce({...order,receipts:[{usd:99.65}],
    settlements:[{kind:'ORDER',customerId:'c',amount:0.35}]});
  expect(await readGroupFinance(user,key)).toMatchObject({
    status:'available',receivableCents:10000,receivedCents:9965,roundingAdjustmentCents:35,outstandingCents:0,
  });
});
it('does not certify an unsupported currency or rejected publication', async () => {
  const other = { ...snapshot, currency: 'EUR' };
  mockTx.mucontInvoiceGeneration.findUnique.mockResolvedValueOnce({ ...record, snapshot: other, payloadHash: invoicePayloadHash(other) })
    .mockResolvedValueOnce({ ...record, result: 'IGNORED_STALE' });
  for (let i = 0; i < 2; i++) expect(await readGroupFinance(user, key)).toEqual({ status: 'unavailable' });
});
it('separates applied contributions and retains the published amount after local editing', async () => {
  const funding = { originalOrderId: 'o', active: true, receipt: { status: 'RECEIVED' } };
  const credit = { invoiceBatchId: 'b1', billingGroupId, transfersIn: [] };
  mockTx.order.findFirst.mockResolvedValueOnce({ ...order, amount: new Prisma.Decimal(110), receipts: [
    { usd: 90, funding: { id: 'f' } }, { usd: 50, generatedByBalanceTransfer: { state: 'VOIDED' } },
    { usd: 10, outgoingBalanceTransfers: [{ amount: 2 }] }, { usd: 3, generatedByBalanceTransfer: { state: 'COMPLETED' } },
    { usd: 11, status: 'SIGNING_PENDING' },
  ], paymentAllocations: [{ funding, credit, amount: 5 }, { funding: { ...funding, originalOrderId: 'pool' }, credit, amount: 20 },
    { funding, credit: { ...credit, transfersIn: [{ id: 't' }] }, amount: 4 }, { funding: { ...funding, active: false }, credit, amount: 10 }] });
  expect(await readGroupFinance(user, key)).toMatchObject({ invoiceCents: 10000, receivableCents: 11000, receivedCents: 1300,
    prepaymentCents: 2000, transferredCents: 700, outstandingCents: 7000 });
});
