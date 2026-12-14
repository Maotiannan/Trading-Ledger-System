import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { db } from '@/lib/db';
import { deleteCustomerCompanyFile } from '@/lib/customer-company-file-service';
import { restoreRecoveryEntry } from '@/lib/recovery-service';
import { invoiceSourceFetch } from '@/lib/integrations/mucont-invoice-upstream';
import { readInvoiceSourceMetadata } from '@/lib/integrations/mucont-invoice-metadata';
import { readGroupFinance } from '@/lib/integrations/mucont-finance-trace';
import { acceptInvoiceGeneration } from '@/lib/integrations/mucont-invoice-service';
import { acceptPrepaymentGeneration } from '@/lib/prepayments/generation';

jest.mock('@/lib/integrations/mucont-invoice-upstream', () => ({ invoiceSourceFetch: jest.fn() }));
const run = 'trace-' + Date.now();
let actor: Awaited<ReturnType<typeof db.user.create>>;
let customer: Awaited<ReturnType<typeof db.customer.create>>;
beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!);
  if (process.env.MULEDGER_RELIABILITY_ISOLATED !== 'true' || url.hostname !== '127.0.0.1'
    || url.pathname !== '/muledger_reliability_test') throw Error('Isolated database required');
  actor = await db.user.create({ data: { email: run + '@example.invalid', password: 'synthetic', role: 'ADMIN', level: 1 } });
  process.env.MUCONT_INVOICE_ACTOR_ID = actor.id;
  customer = await db.customer.create({ data: { name: run, mark: run, normalizedMark: run, orderName: run,
    ownerId: actor.id, createdBy: actor.id, city: '', phone: '' } });
});
afterAll(() => db.$disconnect());

it('serializes concurrent company deletes and restores with original bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'company-isolated-'));
  process.env.UPLOAD_DIR = dir;
  await mkdir(join(dir, 'customers/files'), { recursive: true });
  const file = join(dir, 'customers/files', run);
  await writeFile(file, 'synthetic');
  const asset = await db.uploadedAsset.create({ data: { name: run, path: '/upload/images/customers/files/' + run,
    createdBy: actor.id, category: 'CUSTOMER_FILE', attachedId: customer.id, attachedType: 'CUSTOMER_FILE',
    sizeBytes: 9, mimeType: 'text/plain', status: 'ATTACHED' } });
  await Promise.all([1, 2].map(() => deleteCustomerCompanyFile(actor, asset.id)));
  const rows = await db.recoveryEntry.findMany({ where: { resourceId: asset.id } });
  expect(rows).toHaveLength(1);
  const restored = await Promise.all([1, 2].map(() => restoreRecoveryEntry(actor, rows[0].id)));
  expect(restored.map(r => r.alreadyRestored).sort()).toEqual([false, true]);
  expect(await readFile(file, 'utf8')).toBe('synthetic');
  expect((await db.uploadedAsset.findUniqueOrThrow({ where: { id: asset.id } })).status).toBe('ATTACHED');
});

it('keeps stale deliveries rejected and scopes live balances by stable group', async () => {
  const customerSnapshot = { mark: run, name: run, phone: null, city: null };
  const key = { invoiceBatchId: run, generationId: run, publicationSequence: 9 };
  const group = { billingGroupId: run, muledgerCustomerId: customer.id, goodsAmount: '100.00',
    adjustmentAmount: '0.00', freightAmount: '0.00', totalAmount: '100.00' };
  const snapshot = { invoiceBatchId: run, invoiceNo: run, currency: 'USD', invoiceTotal: '100.00' };
  const ref = { sourceOrderNo: run, displayOrderNo: run };
  const generatedAt = new Date().toISOString();
  const input = { schemaVersion: 1, source: 'MUCONT', generatedAt, ...key, ...snapshot, documentVersion: 5,
    customers: [{ ...group, customerSnapshot, orderRefs: [ref] }] };
  expect(await acceptInvoiceGeneration(input)).toMatchObject({ result: 'APPLIED' });
  expect(await acceptInvoiceGeneration(input)).toMatchObject({ result: 'DUPLICATE' });
  for (const [publicationSequence, documentVersion] of [[8, 5], [10, 4]]) {
    const stale = { schemaVersion: 2, source: 'MUCONT', generationId: run + publicationSequence, generatedAt,
      publicationSequence, documentVersion, snapshot: { ...snapshot, customers: [{ ...group, orderRefs: [{ ...ref, binding: null }] }] },
      customerSnapshots: [{ billingGroupId: run, customerSnapshot }], plan: { planId: run, version: 1, hash: 'a'.repeat(64) } };
    const results = await Promise.all([1, 2].map(() => acceptPrepaymentGeneration(stale)));
    expect(results.map(r => r.result)).toEqual(['IGNORED_STALE', 'IGNORED_STALE']);
  }
  const trace = { ...key, billingGroupId: run };
  const other = await db.user.create({ data: { email: run + '-other@example.invalid', password: 'synthetic', role: 'ADMIN', level: 1 } });
  expect(await readGroupFinance(other, trace)).toEqual({ status: 'forbidden' });
  expect(await readGroupFinance(actor, trace)).toMatchObject({ status: 'available', outstandingCents: 10000 });
  const order = await db.order.findFirstOrThrow({ where: { orderNo: run } });
  await db.receipt.create({ data: { orderId: order.id, orderNo: run, usd: 25, createdBy: actor.id, status: 'RECEIVED' } });
  expect(await readGroupFinance(actor, trace)).toMatchObject({ receivedCents: 2500, outstandingCents: 7500 });
});

it('verifies 100 unchanged invoices without rewriting business rows', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ invoiceBatchId: run + '-meta-' + i, availability: 'available',
    metadataVersion: 2, sourceUpdatedAt: '2026-12-01T00:00:00Z', departureDate: null, releaseDate: null,
    estimatedArrivalDate: null, creditInsurance: null, billOfLading: null }));
  const ids = items.map(i => i.invoiceBatchId);
  const stamp = new Date('2026-01-01T00:00:00Z');
  await db.invoice.createMany({ data: ids.map(id => ({ id, invNo: id, createdBy: actor.id, updatedAt: stamp })) });
  await db.mucontInvoiceSource.createMany({ data: items.map(metadata => ({ invoiceBatchId: metadata.invoiceBatchId,
    invoiceId: metadata.invoiceBatchId, metadataVersion: 2, metadataAvailability: 'available', metadata })) });
  jest.mocked(invoiceSourceFetch).mockResolvedValue(new Response(JSON.stringify({ schemaVersion: 1, items })));
  const output = await readInvoiceSourceMetadata(ids);
  expect([...output.values()].filter(r => !r.stale)).toHaveLength(100);
  expect(await db.invoice.count({ where: { id: { in: ids }, updatedAt: stamp } })).toBe(100);
});
