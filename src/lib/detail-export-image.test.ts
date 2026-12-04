import sharp from 'sharp';
import {
  buildDetailExportViewModel,
  buildDetailExportSvg,
  getDetailExportFontPaths,
  renderDetailExportJpeg,
  type DetailExportViewModel,
} from '@/lib/detail-export-image';

jest.mock('@/lib/db', () => ({
  db: {
    order: {
      findMany: jest.fn(),
    },
    receipt: {
      findMany: jest.fn(),
    },
  },
}));

import { db } from '@/lib/db';

const mockDb = db as unknown as {
  order: {
    findMany: jest.Mock;
  };
  receipt: {
    findMany: jest.Mock;
  };
};

const viewModel: DetailExportViewModel = {
  dateLabel: '05 / 05 / 2026',
  totalAmount: 101326,
  transactionCount: 20,
  footerAgentLabel: 'Mitty Group',
  rows: [
    { index: 1, mark: 'Simagan', orderNo: 'Simagan-07', type: 'Final', amount: 5277 },
    { index: 2, mark: 'Sabou', orderNo: 'Sabou-01', type: 'Final', amount: 3003 },
    { index: 6, mark: 'THP', orderNo: 'THP-04', type: 'Initial', amount: 3070 },
    { index: 7, mark: 'DEP', orderNo: 'DEP-01', type: 'Deposit', amount: 500 },
    { index: 8, mark: 'AMD', orderNo: 'AMD-05', type: 'Std', amount: 3000 },
    { index: 9, mark: 'FULL', orderNo: 'FULL-01', type: 'Full payment', amount: 9000 },
  ],
};

describe('detail-export-image', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('classifies payment detail rows from order balance and receipt history', async () => {
    mockDb.order.findMany.mockResolvedValueOnce([
      { id: 'order-initial', orderBalance: 2785 },
      { id: 'order-std', orderBalance: 1197 },
      { id: 'order-final', orderBalance: 0 },
    ]);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      { id: 'receipt-initial', orderId: 'order-initial', createdAt: new Date('2026-05-01T00:00:00.000Z') },
      { id: 'receipt-std-old', orderId: 'order-std', createdAt: new Date('2026-04-01T00:00:00.000Z') },
      { id: 'receipt-std-current', orderId: 'order-std', createdAt: new Date('2026-05-01T00:00:00.000Z') },
      { id: 'receipt-final-old', orderId: 'order-final', createdAt: new Date('2026-04-01T00:00:00.000Z') },
      { id: 'receipt-final-current', orderId: 'order-final', createdAt: new Date('2026-05-01T00:00:00.000Z') },
    ]);

    const model = await buildDetailExportViewModel({
      id: 'detail-1',
      date: '2026-05-05T00:00:00.000Z',
      createdAt: '2026-05-06T00:00:00.000Z',
      totalAmount: 340,
      swift: { status: 'RECEIVED' },
      agent: { companyName: 'Mitty Group' },
      items: [
        { mark: 'THP', orderNo: 'THP-04', amount: 100, receipt: { id: 'receipt-initial', orderNo: 'THP-04', orderId: 'order-initial', createdAt: '2026-05-01T00:00:00.000Z' } },
        { mark: 'MSP', orderNo: 'MSP-06', amount: 120, receipt: { id: 'receipt-std-current', orderNo: 'MSP-06', orderId: 'order-std', createdAt: '2026-05-01T00:00:00.000Z' } },
        { mark: 'IBS', orderNo: 'IBS-01', amount: 120, receipt: { id: 'receipt-final-current', orderNo: 'IBS-01', orderId: 'order-final', createdAt: '2026-05-01T00:00:00.000Z' } },
      ],
    }, ['detail-owner']);

    expect(model.rows.map((row) => ({ orderNo: row.orderNo, type: row.type }))).toEqual([
      { orderNo: 'THP-04', type: 'Initial' },
      { orderNo: 'MSP-06', type: 'Std' },
      { orderNo: 'IBS-01', type: 'Final' },
    ]);
  });

  it('classifies cleared balances as Final once SWIFT has entered bank transfer', async () => {
    mockDb.order.findMany.mockResolvedValueOnce([
      { id: 'order-final', orderBalance: 0 },
    ]);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      { id: 'receipt-final-old', orderId: 'order-final', createdAt: new Date('2026-04-01T00:00:00.000Z') },
      { id: 'receipt-final-current', orderId: 'order-final', createdAt: new Date('2026-05-01T00:00:00.000Z') },
    ]);

    const model = await buildDetailExportViewModel({
      id: 'detail-1',
      date: '2026-05-05T00:00:00.000Z',
      createdAt: '2026-05-06T00:00:00.000Z',
      totalAmount: 120,
      swift: { status: 'Bank_Transfer' },
      items: [
        { mark: 'IBS', orderNo: 'IBS-01', amount: 120, receipt: { id: 'receipt-final-current', orderNo: 'IBS-01', orderId: 'order-final', createdAt: '2026-05-01T00:00:00.000Z' } },
      ],
    }, ['detail-owner']);

    expect(model.rows[0].type).toBe('Final');
  });

  it('classifies a first real-invoice payment that clears the order as Full payment', async () => {
    mockDb.order.findMany.mockResolvedValueOnce([
      { id: 'order-first-final', orderBalance: 0 },
    ]);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      { id: 'receipt-first-final', orderId: 'order-first-final', createdAt: new Date('2026-05-01T00:00:00.000Z') },
    ]);

    const model = await buildDetailExportViewModel({
      id: 'detail-1',
      date: '2026-05-05T00:00:00.000Z',
      createdAt: '2026-05-06T00:00:00.000Z',
      totalAmount: 120,
      swift: { status: 'RECEIVED' },
      items: [
        { mark: 'IBS', orderNo: 'IBS-01', amount: 120, receipt: { id: 'receipt-first-final', orderNo: 'IBS-01', orderId: 'order-first-final', createdAt: '2026-05-01T00:00:00.000Z' } },
      ],
    }, ['detail-owner']);

    expect(model.rows[0].type).toBe('Full payment');
  });

  it('classifies a cleared real invoice balance as Final even before SWIFT is attached', async () => {
    mockDb.order.findMany.mockResolvedValueOnce([
      { id: 'order-final', orderBalance: 0, invoice: { invNo: 'INV-001' } },
    ]);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      { id: 'receipt-final-old', orderId: 'order-final', createdAt: new Date('2026-04-01T00:00:00.000Z') },
      { id: 'receipt-final-current', orderId: 'order-final', createdAt: new Date('2026-05-01T00:00:00.000Z') },
    ]);

    const model = await buildDetailExportViewModel({
      id: 'detail-1',
      date: '2026-05-05T00:00:00.000Z',
      createdAt: '2026-05-06T00:00:00.000Z',
      totalAmount: 120,
      swift: null,
      items: [
        { mark: 'IBS', orderNo: 'IBS-01', amount: 120, receipt: { id: 'receipt-final-current', orderNo: 'IBS-01', orderId: 'order-final', createdAt: '2026-05-01T00:00:00.000Z' } },
      ],
    }, ['detail-owner']);

    expect(model.rows[0].type).toBe('Final');
  });

  it('classifies a first deposit receipt as Deposit instead of Initial', async () => {
    mockDb.order.findMany.mockResolvedValueOnce([
      { id: 'order-pool', orderBalance: -1500, invoice: { invNo: 'DEPOSIT_POOL' } },
    ]);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      { id: 'receipt-pool', orderId: 'order-pool', createdAt: new Date('2026-05-01T00:00:00.000Z') },
    ]);

    const model = await buildDetailExportViewModel({
      id: 'detail-1',
      date: '2026-05-05T00:00:00.000Z',
      createdAt: '2026-05-06T00:00:00.000Z',
      totalAmount: 1500,
      swift: { status: 'RECEIVED' },
      items: [
        { mark: 'SOW', orderNo: 'SOW-02', amount: 1500, receipt: { id: 'receipt-pool', orderNo: 'SOW-02', orderId: 'order-pool', isDeposit: true, createdAt: '2026-05-01T00:00:00.000Z' } },
      ],
    }, ['detail-owner']);

    expect(model.rows[0].type).toBe('Deposit');
  });

  it('builds svg content using the payment details export layout', () => {
    const svg = buildDetailExportSvg(viewModel);

    expect(svg).toContain('TOTAL');
    expect(svg).toContain('TRANSACTIONS');
    expect(svg).toContain('ORDER NO');
    expect(svg).toContain('Simagan');
    expect(svg).toContain('Simagan-07');
    expect(svg).toContain('Final');
    expect(svg).toContain('Full payment');
    expect(svg).toContain('Initial');
    expect(svg).toContain('Deposit');
    expect(svg).toContain('Standard');
    expect(svg).toContain('TOTAL TRANSFERRED');
    expect(svg).toContain('Mitty Group · Disbursement');
    expect(svg).toContain('20 records');
    expect(svg).toContain('data:image/png;base64,');
  });

  it('renders Deposit with the same blue badge styling as Initial', () => {
    const svg = buildDetailExportSvg({
      ...viewModel,
      rows: [
        { index: 1, mark: 'DEP', orderNo: 'DEP-01', type: 'Deposit', amount: 500 },
      ],
    });

    expect(svg).toContain('width="56" height="21" rx="4" fill="#eaedfa"');
    expect(svg).toContain('font-size="11" font-weight="700" text-anchor="middle" dominant-baseline="middle" fill="#415cc3">Deposit</text>');
  });

  it('renders a readable jpeg buffer from the export layout', async () => {
    const jpeg = await renderDetailExportJpeg(viewModel);
    const metadata = await sharp(jpeg).metadata();

    expect(Buffer.isBuffer(jpeg)).toBe(true);
    expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(metadata.width).toBe(720);
    expect((metadata.height ?? 0) > 0).toBe(true);
  });

  it('keeps the export layout readable on portrait mobile screens', () => {
    const svg = buildDetailExportSvg(viewModel);

    expect(svg).toContain('width="720"');
    expect(svg).toContain('font-size="15" font-weight="700" dominant-baseline="middle" fill="#000000">Simagan');
    expect(svg).toContain('fill="#415cc3"');
    expect(svg).toContain('font-size="16" font-weight="700" fill="#ffffff" letter-spacing="0.8">MARK');
    expect(svg).toContain('font-size="13" font-weight="700" fill="#000000" dominant-baseline="middle"><tspan');
    expect(svg).toContain('>Simagan-07</tspan>');
    expect(svg).toContain('font-size="12" font-weight="700" dominant-baseline="middle" fill="#000000">Standard');
    expect(svg).toContain('font-size="24" font-weight="700" fill="#415cc3">$101,326</text>');
    expect(svg).toContain('font-size="11" font-weight="700" fill="#000000" letter-spacing="1.1">TOTAL');
    expect(svg).toContain('font-size="22" font-weight="700" fill="#ffffff" letter-spacing="0.6">TOTAL TRANSFERRED');
    expect(svg).toContain('font-size="15" fill="#415cc3">Mitty Group · Disbursement');
    expect(svg).toContain('font-size="15" text-anchor="end" fill="#415cc3">20 records');
  });

  it('uses blue date text and wraps long order numbers inside their table cell', () => {
    const svg = buildDetailExportSvg({
      ...viewModel,
      rows: [
        {
          index: 1,
          mark: 'LONG',
          orderNo: 'SUPER-DT2-10B/SUPER-DT2-11B/SUPER-DT2-12B',
          type: 'Std',
          amount: 30040,
        },
      ],
    });

    expect(svg).toContain(`fill="#415cc3">${viewModel.dateLabel}</text>`);
    expect(svg).toContain('<tspan');
    expect(svg).toContain('SUPER-DT2-10B/');
    expect(svg).toContain('SUPER-DT2-11B/');
    expect(svg).toContain('dominant-baseline="middle"');
  });

  it('renders table titles as white text on the same blue fill as the bottom total bar', () => {
    const svg = buildDetailExportSvg(viewModel);

    expect(svg).toContain(`x="24" y="166" width="672" height="42" fill="#415cc3"`);
    expect(svg).toContain('font-size="16" font-weight="700" fill="#ffffff" letter-spacing="0.8">#</text>');
    expect(svg).toContain('font-size="16" font-weight="700" fill="#ffffff" letter-spacing="0.8">MARK</text>');
    expect(svg).toContain('font-size="16" font-weight="700" fill="#ffffff" letter-spacing="0.8">ORDER NO</text>');
    expect(svg).toContain('font-size="16" font-weight="700" fill="#ffffff" letter-spacing="0.8">TYPE</text>');
    expect(svg).toContain('font-size="16" font-weight="700" text-anchor="end" fill="#ffffff" letter-spacing="0.8">AMOUNT</text>');
  });

  it('renders Final and Full payment types in green', () => {
    const svg = buildDetailExportSvg({
      ...viewModel,
      rows: [
        { index: 1, mark: 'FIN', orderNo: 'FIN-01', type: 'Final', amount: 100 },
        { index: 2, mark: 'FUL', orderNo: 'FUL-01', type: 'Full payment', amount: 200 },
      ],
    });

    expect(svg).toContain('fill="#daf7e4"');
    expect(svg).toContain('fill="#128a3a">Final</text>');
    expect(svg).toContain('fill="#128a3a">Full payment</text>');
  });

  it('keeps spaces in order numbers while applying wrapped SVG text', () => {
    const svg = buildDetailExportSvg({
      ...viewModel,
      rows: [
        {
          index: 1,
          mark: 'OUM',
          orderNo: 'OUMAR LAH-01',
          type: 'Initial',
          amount: 1200,
        },
      ],
    });

    expect(svg).toContain('OUMAR LAH-01');
  });

  it('uses bundled Arial font files for deterministic server rendering', () => {
    const fontPaths = getDetailExportFontPaths();

    expect(fontPaths).toEqual(expect.arrayContaining([
      expect.stringMatching(/arial\.ttf$/),
      expect.stringMatching(/arial-bold\.ttf$/),
    ]));
  });
});
