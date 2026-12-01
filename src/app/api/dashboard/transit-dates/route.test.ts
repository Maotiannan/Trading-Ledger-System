import { POST } from './route';
import { db } from '@/lib/db';
import { invoiceSourceFetch } from '@/lib/integrations/mucont-invoice-upstream';
import { buildOrderVisibilityWhere } from '@/lib/resource-visibility';

jest.mock('next/server', () => ({
  NextResponse: { json: (body: unknown, init?: ResponseInit) => ({ status: init?.status ?? 200, json: async () => body }) },
}));
jest.mock('@/lib/route-auth', () => ({
  withAuth: (handler: (req: Request, user: unknown) => Promise<unknown>) =>
    (req: Request) => handler(req, { id: 'viewer' }),
}));
jest.mock('@/lib/db', () => ({ db: { invoice: { findMany: jest.fn() } } }));
jest.mock('@/lib/resource-visibility', () => ({
  ...jest.requireActual('@/lib/resource-visibility'), getOwnerVisibleIds: async () => ['viewer'],
}));
jest.mock('@/lib/integrations/mucont-invoice-upstream', () => ({ invoiceSourceFetch: jest.fn() }));

const call = (invoiceNos: string[]) => POST({ json: async () => ({ invoiceNos }) } as never);
const visible = db.invoice.findMany as jest.Mock;
const source = invoiceSourceFetch as jest.Mock;
beforeEach(() => jest.resetAllMocks());

it('reads dates for visible invoice numbers without requiring a linked source batch', async () => {
  visible.mockResolvedValue([{ invNo: 'OLD' }]);
  const row = { invoiceNo: 'OLD', departureDate: '2026-12-01', estimatedArrivalDate: null };
  source.mockResolvedValue({ json: async () => ({ items: [row, { ...row, invoiceNo: 'PRIVATE' }] }) });
  const result = await call(['OLD', 'PRIVATE', 'OLD', 'X'.repeat(150)]);
  expect(visible.mock.calls[0][0].where.orders.some).toEqual(buildOrderVisibilityWhere(['viewer']));
  expect(JSON.parse(source.mock.calls[0][1].body)).toEqual({ invoiceNos: ['OLD'] });
  expect(await result.json()).toEqual({ success: true, data: [row] });
});

it('skips the source when no requested number is visible, and rejects oversized batches', async () => {
  visible.mockResolvedValue([]);
  expect(await (await call(['MISSING'])).json()).toEqual({ success: true, data: [] });
  expect((await call(Array(101).fill('INV'))).status).toBe(400);
  expect(source).not.toHaveBeenCalled();
});

it('reports an upstream outage separately from a missing date', async () => {
  visible.mockResolvedValue([{ invNo: 'OLD' }]);
  source.mockRejectedValue(new Error('offline'));
  expect((await call(['OLD'])).status).toBe(503);
});
