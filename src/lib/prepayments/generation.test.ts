/** @jest-environment node */
import { acceptPrepaymentGeneration } from './generation';
import { applyPlan } from './service';
import { acceptInvoiceGeneration } from '@/lib/integrations/mucont-invoice-service';
import { parsePrepaymentGeneration } from './generation';

jest.mock('@/lib/db', () => ({ db: {} }));
jest.mock('@/lib/transaction', () => ({ runFinancialTransaction: (fn: (tx: unknown) => unknown) => fn(mockTx) }));
jest.mock('@/lib/order-balance-lock', () => ({ lockOrderBalances: jest.fn() }));
jest.mock('@/lib/order-balance-service', () => ({ updateOrderBalance: async () => ({ computed: 1 }) }));
jest.mock('@/lib/audit', () => ({ recordAuditEventInTransaction: jest.fn() }));
jest.mock('./group-cancellation', () => ({ validateGroupChanges: jest.fn() }));
jest.mock('./service', () => ({ validatePlanForApplication: jest.fn(), planFundingPools: async () => [], applyPlan: jest.fn() }));

const plan = { planId: 'p', version: 1, hash: 'a'.repeat(64) };
function request(publicationSequence: number, documentVersion: number) {
  return { schemaVersion: 2, source: 'MUCONT', generationId: 'gen-' + publicationSequence, publicationSequence,
    documentVersion, generatedAt: '2026-11-01T00:00:00Z', plan,
    snapshot: { invoiceBatchId: 'batch', invoiceNo: 'INV', currency: 'USD', invoiceTotal: '1.00',
      customers: [{ billingGroupId: 'g', muledgerCustomerId: 'c', goodsAmount: '1.00', totalAmount: '1.00',
        adjustmentAmount: '0.00', freightAmount: '0.00', orderRefs: [{ sourceOrderNo: 'O', displayOrderNo: 'O', binding: null }] }] },
    customerSnapshots: [{ billingGroupId: 'g', customerSnapshot: { name: 'C', mark: 'C', phone: null, city: null } }] };
}
const source = { invoiceBatchId: 'batch', invoiceId: 'inv', publicationSequence: 9, documentVersion: 5, groups: [] };
const invoice = { id: 'inv', invNo: 'INV', orders: [] };
const rows = new Map<string, Record<string, unknown>>();
const mockTx = {
  user: { findFirst: () => ({ id: 'admin' }) }, $queryRaw: jest.fn(),
  mucontInvoiceSource: { upsert: jest.fn(), findUnique: () => source, findUniqueOrThrow: () => source, update: jest.fn() },
  mucontInvoiceGeneration: {
    findUnique: ({ where }: { where: { generationId: string } }) => rows.get(where.generationId),
    create: ({ data }: { data: { generationId: string } }) => rows.set(data.generationId, data),
  },
  prepaymentPlan: { findUnique: jest.fn() },
  customer: { findMany: () => [{ id: 'c', orderName: 'C' }] },
  invoice: { findUniqueOrThrow: () => invoice, update: () => invoice, findFirst: jest.fn() },
  order: { findMany: () => [], findFirst: jest.fn(), create: () => ({ id: 'o', amount: 1 }) },
  orderAlias: { findFirst: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  mucontInvoiceGroup: { upsert: jest.fn() },
};
const applied = { id: 'p', version: 1, invoiceBatchId: 'batch', ledgerInvoiceId: 'inv', state: 'APPLIED', planHash: plan.hash };
beforeEach(() => {
  process.env.MUCONT_INVOICE_ACTOR_ID = 'admin';
  rows.clear();
  jest.clearAllMocks();
  mockTx.prepaymentPlan.findUnique.mockResolvedValue(applied);
});
it.each([[8, 5], [10, 4]])('keeps rejected %i/%i stale across lost acknowledgements and plan reuse', async (seq, doc) => {
  const body = request(seq, doc);
  expect(await acceptPrepaymentGeneration(body)).toMatchObject({ result: 'IGNORED_STALE' });
  expect(applyPlan).not.toHaveBeenCalled();
  expect(mockTx.mucontInvoiceSource.update).not.toHaveBeenCalled();
  await acceptPrepaymentGeneration(request(11, 6));
  for (let i = 0; i < 100; i++) expect(await acceptPrepaymentGeneration(body)).toMatchObject({ result: 'IGNORED_STALE' });
  expect(applyPlan).toHaveBeenCalledTimes(1);
  await expect(acceptPrepaymentGeneration({ ...body, documentVersion: 8 })).rejects.toMatchObject({ status: 409 });
});
it('replays only a proven successful generation without applying twice', async () => {
  const body = request(11, 6);
  await acceptPrepaymentGeneration(body);
  for (let i = 0; i < 100; i++) expect(await acceptPrepaymentGeneration(body)).toMatchObject({ result: 'DUPLICATE', ledgerInvoiceId: 'inv' });
  expect(applyPlan).toHaveBeenCalledTimes(1);
  for (const change of [{ state: 'RESERVED' }, { version: 2 }, { planHash: 'x' }, { ledgerInvoiceId: 'other' }, { invoiceBatchId: 'other' }]) {
    mockTx.prepaymentPlan.findUnique.mockResolvedValueOnce({ ...applied, ...change });
    await expect(acceptPrepaymentGeneration(body)).rejects.toMatchObject({ status: 409 });
  }
  rows.get(body.generationId)!.result = 'UNKNOWN';
  await expect(acceptPrepaymentGeneration(body)).rejects.toMatchObject({ status: 409 });
});
it('preserves stale V1 receipts', async () => {
  const { legacy } = parsePrepaymentGeneration(request(8, 5));
  await acceptInvoiceGeneration(legacy);
  expect(await acceptInvoiceGeneration(legacy)).toMatchObject({ result: 'IGNORED_STALE' });
});

if (process.env.LEDGER_SYNTHETIC_EXCHANGE) {
  it.each(['8-5', '10-4'])('replays Cont synthetic fixture %s', async key => {
    const fs = await import('node:fs/promises');
    const folder = process.env.LEDGER_SYNTHETIC_EXCHANGE!;
    const load = async (method: string) => JSON.parse(await fs.readFile(folder + '/' + key + '-' + method + '.json', 'utf8'));
    const input = await load('post');
    const evidence = await load('get');
    expect(evidence.state).toBe('RESERVED');
    expect(evidence.plan).toEqual(input.plan);
    expect(evidence.snapshot.invoiceBatchId).toBe(input.snapshot.invoiceBatchId);
    mockTx.prepaymentPlan.findUnique.mockResolvedValue(evidence);
    for (const phase of ['first', 'retry']) {
      const result = await acceptPrepaymentGeneration(input);
      expect(result).toMatchObject({ result: 'IGNORED_STALE', plan: evidence.plan });
      await fs.writeFile(folder + '/' + key + '-' + phase + '.json', JSON.stringify(result), { mode: 0o600 });
    }
    expect(applyPlan).not.toHaveBeenCalled();
    expect(mockTx.mucontInvoiceSource.update).not.toHaveBeenCalled();
  });
}
