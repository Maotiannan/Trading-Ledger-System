/** @jest-environment node */
import { db } from '@/lib/db';
import { invoiceSourceFetch } from './mucont-invoice-upstream';
import { readInvoiceSourceMetadata, prepareNotificationInvoiceDates } from './mucont-invoice-metadata';
jest.mock('@/lib/integrations/mucont-invoice-upstream', () => ({ invoiceSourceFetch: jest.fn() }));
jest.mock('@/lib/db', () => ({ db: {
  mucontInvoiceSource: { findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  invoice: { update: jest.fn() }, $transaction: jest.fn(), $queryRaw: jest.fn(),
} }));
const metadata = { invoiceBatchId: 'batch', availability: 'available', metadataVersion: 2, sourceUpdatedAt: '2026-11-11T00:00:00Z',
  departureDate: '2026-10-01', estimatedArrivalDate: null, releaseDate: '2026-11-01', creditInsurance: null, billOfLading: null };
const source = { invoiceId: 'invoice', invoiceBatchId: 'batch', metadata, metadataVersion: 2, metadataAvailability: 'available', metadataReadAt: new Date() };
beforeEach(() => {
  jest.clearAllMocks();
  (db.mucontInvoiceSource.findMany as jest.Mock).mockResolvedValue([source]);
  (db.mucontInvoiceSource.update as jest.Mock).mockResolvedValue(source);
  (db.$transaction as jest.Mock).mockImplementation((callback) => callback(db));
  (invoiceSourceFetch as jest.Mock).mockResolvedValue({ json: async () => ({ schemaVersion: 1, items: [metadata] }) });
});
it('reads in one batch, refreshes only date/cache fields and returns current metadata', async () => {
  const result = await readInvoiceSourceMetadata(['invoice', 'invoice']);
  expect(invoiceSourceFetch).toHaveBeenCalledTimes(1);
  expect(result.get('invoice')?.stale).toBe(false);
  expect(db.invoice.update).toHaveBeenCalledWith({ where: { id: 'invoice' }, data: {
    shipDate: new Date('2026-10-01'), releaseDate: new Date('2026-11-01'), estimatedArrivalDate: null,
  } });
});
it('retains successful dates on transport errors and defers notification preparation', async () => {
  (invoiceSourceFetch as jest.Mock).mockRejectedValue(new Error('offline'));
  const result = await readInvoiceSourceMetadata(['invoice']);
  expect(result.get('invoice')).toMatchObject({ stale: true, metadata });
  expect(db.invoice.update).not.toHaveBeenCalled();
  await expect(prepareNotificationInvoiceDates({ notificationIds: ['notification'] })).rejects.toMatchObject({ status: 503 });
});
it('does not clear dates on deleted source or overwrite newer cached metadata', async () => {
  (invoiceSourceFetch as jest.Mock).mockResolvedValue({ json: async () => ({ schemaVersion: 1, items: [{ invoiceBatchId: 'batch', availability: 'deleted' }] }) });
  expect((await readInvoiceSourceMetadata(['invoice'])).get('invoice')).toMatchObject({ stale: true, metadata, availability: 'deleted' });
  expect(db.invoice.update).not.toHaveBeenCalled();
  (invoiceSourceFetch as jest.Mock).mockResolvedValue({ json: async () => ({ schemaVersion: 1, items: [{ ...metadata, metadataVersion: 1, releaseDate: null }] }) });
  expect((await readInvoiceSourceMetadata(['invoice'])).get('invoice')?.metadata?.releaseDate).toBe('2026-11-01');
  expect(db.invoice.update).not.toHaveBeenCalled();
});
it('rejects incomplete source batches rather than treating missing IDs as empty dates', async () => {
  (invoiceSourceFetch as jest.Mock).mockResolvedValue({ json: async () => ({ schemaVersion: 1, items: [] }) });
  expect((await readInvoiceSourceMetadata(['invoice'])).get('invoice')?.stale).toBe(true);
  expect(db.invoice.update).not.toHaveBeenCalled();
});

it('clears a previously released date only when the newer source confirms a null date', async () => {
  const cleared = { ...metadata, metadataVersion: 3, releaseDate: null };
  jest.mocked(invoiceSourceFetch).mockResolvedValue(new Response(JSON.stringify({ schemaVersion: 1, items: [cleared] })));
  (db.mucontInvoiceSource.update as jest.Mock).mockResolvedValue({ ...source, metadata: cleared });
  expect((await readInvoiceSourceMetadata(['invoice'])).get('invoice')).toMatchObject({ stale: false, metadata: { releaseDate: null } });
  expect(db.invoice.update).toHaveBeenCalledWith({
    where: { id: 'invoice' }, data: expect.objectContaining({ releaseDate: null }),
  });
});

it('keeps unverified dates and skips remaining batches after the interactive deadline', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({
    ...source, invoiceId: 'invoice-' + index, invoiceBatchId: 'batch-' + index,
  }));
  (db.mucontInvoiceSource.findMany as jest.Mock).mockResolvedValue(rows);
  const deadline = new AbortController();
  jest.mocked(invoiceSourceFetch).mockImplementationOnce(async (_path, init) => {
    expect(init?.signal).toBe(deadline.signal);
    deadline.abort();
    throw new Error('deadline');
  });
  const result = await readInvoiceSourceMetadata(rows.map(row => row.invoiceId), { signal: deadline.signal });
  expect(invoiceSourceFetch).toHaveBeenCalledTimes(1);
  expect(db.invoice.update).not.toHaveBeenCalled();
  expect(result.size).toBe(101);
  expect(result.get('invoice-100')).toMatchObject({ stale: true, metadata: { releaseDate: '2026-11-01' } });
});

it('keeps v2 unverified after not_found and a late v1, including at dispatch', async () => {
  const missing = { invoiceBatchId: 'batch', availability: 'not_found' };
  const late = { ...metadata, metadataVersion: 1 };
  (invoiceSourceFetch as jest.Mock).mockResolvedValueOnce({ json: async () => ({ schemaVersion: 1, items: [missing] }) })
    .mockResolvedValue({ json: async () => ({ schemaVersion: 1, items: [late] }) });
  await readInvoiceSourceMetadata(['invoice']);
  const cached = { ...source, metadataAvailability: 'not_found' };
  (db.mucontInvoiceSource.findMany as jest.Mock).mockResolvedValue([cached]);
  expect((await readInvoiceSourceMetadata(['invoice'])).get('invoice')).toMatchObject({
    stale: true, availability: 'not_found', metadata, readAt: source.metadataReadAt,
  });
  await expect(prepareNotificationInvoiceDates({ notificationIds: ['n'] })).rejects.toMatchObject({ status: 503 });
});
it('rejects a source mapping that disappears between notification lookup and verification', async () => {
  (db.mucontInvoiceSource.findMany as jest.Mock).mockResolvedValueOnce([source]).mockResolvedValueOnce([]);
  await expect(prepareNotificationInvoiceDates({ notificationIds: ['n'] })).rejects.toMatchObject({ status: 503 });
});
it('measures a batch of 100 identical already projected versions', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...source, invoiceId: 'i' + i, invoiceBatchId: 'b' + i,
    metadata: { ...metadata, invoiceBatchId: 'b' + i }, invoice: { shipDate: new Date('2026-10-01'),
      releaseDate: new Date('2026-11-01'), estimatedArrivalDate: null } }));
  (db.mucontInvoiceSource.findMany as jest.Mock).mockResolvedValue(rows);
  (db.mucontInvoiceSource.update as jest.Mock).mockImplementation(({ where }) => rows.find(r => r.invoiceBatchId === where.invoiceBatchId));
  (invoiceSourceFetch as jest.Mock).mockResolvedValue({ json: async () => ({ schemaVersion: 1, items: rows.map(r => r.metadata) }) });
  const result = await readInvoiceSourceMetadata(rows.map(r => r.invoiceId));
  expect([...result.values()].filter(r => !r.stale)).toHaveLength(100);
  expect(db.mucontInvoiceSource.updateMany).toHaveBeenCalledTimes(1);
  expect([db.$transaction, db.mucontInvoiceSource.update, db.invoice.update].map(fn => (fn as jest.Mock).mock.calls.length)).toEqual([1, 0, 0]);
});

it('enriches a legacy snapshot once, survives an old server and rejects conflicting same-version container numbers', async () => {
  const enriched = { ...metadata, containerNo: 'TEST 123' };
  const reply = (item: typeof metadata & { containerNo?: string | null }) =>
    jest.mocked(invoiceSourceFetch).mockResolvedValueOnce(new Response(JSON.stringify({ schemaVersion: 1, items: [item] })));
  reply(enriched);
  expect((await readInvoiceSourceMetadata(['invoice'])).get('invoice')).toMatchObject({ stale: false, metadata: enriched });
  expect(invoiceSourceFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    headers: { 'X-MuLedger-Invoice-Fields': 'containerNo' },
  }));
  expect(db.mucontInvoiceSource.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ metadata: enriched }) }));
  (db.mucontInvoiceSource.findMany as jest.Mock).mockResolvedValue([{ ...source, metadata: enriched }]);
  reply(metadata);
  expect((await readInvoiceSourceMetadata(['invoice'])).get('invoice')).toMatchObject({ stale: false, metadata: enriched });
  reply({ ...metadata, containerNo: 'DIFFERENT' });
  expect((await readInvoiceSourceMetadata(['invoice'])).get('invoice')).toMatchObject({ stale: true, metadata: enriched });
  expect(db.mucontInvoiceSource.update).toHaveBeenCalledTimes(1);
  reply({ ...metadata, metadataVersion: 3, containerNo: null });
  expect((await readInvoiceSourceMetadata(['invoice'])).get('invoice')).toMatchObject({ stale: false, metadata: { containerNo: null } });
});
