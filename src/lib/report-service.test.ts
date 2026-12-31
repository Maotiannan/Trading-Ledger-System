import { receiptBalanceSelect } from '@/lib/prepayments/balance-select';
import { db } from '@/lib/db';
import { recordAuditEvent } from '@/lib/audit';
import { getOwnerVisibleIds } from '@/lib/resource-visibility';
import { exportReport } from '@/lib/report-service';

jest.mock('@/lib/customer-scope', () => ({customerAccessWhere: async (user: {level: number}) => ({ownerId:{in:user.level===2?[]:['allowed']}})}));
jest.mock('@/lib/db', () => ({
  db: {
    customer:{findMany:jest.fn(async()=>[{id:'visible'}])},
    settlementAdjustment:{findMany:jest.fn(async()=>[])},
    orderRelocation:{count:jest.fn(async()=>0)},
    order:{findMany:jest.fn()},
    invoice: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
    receipt: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
    detail: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
    swift: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
  },
}));

jest.mock('@/lib/audit', () => ({
  recordAuditEvent: jest.fn(),
}));

jest.mock('@/lib/resource-visibility', () => ({
  buildDetailVisibilityWhere: jest.fn(() => ({})),
  buildInvoiceVisibilityWhere: jest.fn(() => ({})),
  buildOrderVisibilityWhere: jest.fn(() => ({})),
  buildReceiptVisibilityWhere: jest.fn(() => ({})),
  buildSwiftVisibilityWhere: jest.fn(() => ({})),
  getOwnerVisibleIds: jest.fn(),
}));

const mockDb = db as unknown as {
  invoice: { findMany: jest.Mock; count: jest.Mock };
  receipt: { findMany: jest.Mock; count: jest.Mock };
  detail: { findMany: jest.Mock; count: jest.Mock };
  swift: { findMany: jest.Mock; count: jest.Mock };
};
const mockRecordAuditEvent = recordAuditEvent as jest.Mock;
const mockGetOwnerVisibleIds = getOwnerVisibleIds as jest.Mock;

function makeUser() {
  return {
    id: 'admin-1',
    email: 'admin@example.com',
    name: 'Admin',
    role: 'ADMIN',
    level: 1,
    parentId: null,
    createdById: null,
  };
}

describe('report-service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetOwnerVisibleIds.mockResolvedValue(['admin-1']);
  });

  it('separates rounding from cash and scopes transferred credit to its holder', async () => {
    const {Prisma}=await import('@prisma/client');
    const {Workbook}=await import('exceljs');
    const posted={kind:'ORDER',amount:new Prisma.Decimal('0.35'),customerId:'visible'};
    (db.settlementAdjustment.findMany as jest.Mock).mockResolvedValueOnce([posted,{amount:new Prisma.Decimal('-0.60')}]);
    mockDb.invoice.findMany.mockResolvedValueOnce([{invNo:'I',orders:[{
      amount:100,customerId:'visible',receipts:[{usd:99.65,status:'RECEIVED'}],settlements:[posted],
    }]}]);
    for(const model of [mockDb.receipt,mockDb.detail,mockDb.swift]) model.findMany.mockResolvedValueOnce([]);
    const {fileBuffer}=await exportReport(makeUser() as never,'excel');
    expect(db.settlementAdjustment.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where:expect.objectContaining({reversedAt:null,OR:expect.arrayContaining([
        expect.objectContaining({kind:'CREDIT',customerId:{in:['visible']}}),
      ])}),
    }));
    const workbook=new Workbook();
    await workbook.xlsx.load(fileBuffer as never);
    expect(workbook.getWorksheet('Invoices')?.getRow(2).values).toEqual([undefined,'I',1,100,99.65,0,0.35,0.35]);
    const rows=workbook.getWorksheet('Summary')?.getSheetValues();
    expect(rows).toContainEqual([undefined,'Rounding: shortfalls (USD, non-cash)',0.35]);
    expect(rows).toContainEqual([undefined,'Rounding: overpayments (USD, non-cash)',0.6]);
  });

  it('exports customer portions, preserves the original total and paginates PDF',async()=>{
    const {Prisma}=await import('@prisma/client');
    const moves=[{pendingMode:'PART',customerId:'next',customer:{mark:'NEXT',ownerId:'allowed'},amount:new Prisma.Decimal(75),payments:[{amount:new Prisma.Decimal(20)}]}];
    const row={id:'o',amount:100,orderNo:'O',invoice:{invNo:'I'},customerId:'a',customer:{mark:'ORIG'},relocations:moves,receipts:[{usd:20,status:'RECEIVED'}]};
    mockDb.invoice.findMany.mockResolvedValueOnce([{invNo:'I',orders:[row]}]);
    mockDb.receipt.findMany.mockResolvedValue([]);mockDb.detail.findMany.mockResolvedValueOnce([]);mockDb.swift.findMany.mockResolvedValueOnce([]);
    const excel=await exportReport(makeUser() as never,'excel');
    const {Workbook}=await import('exceljs');
    const workbook=new Workbook();
    await workbook.xlsx.load(excel.fileBuffer as never);
    expect(workbook.getWorksheet('Order Relocation')?.getRow(3).values).toEqual([undefined,'I','O','NEXT',75,20,55,55,'Pending']);
    mockDb.invoice.findMany.mockResolvedValueOnce([{invNo:'I',orders:[row]}]);
    mockDb.detail.findMany.mockResolvedValueOnce([]);mockDb.swift.findMany.mockResolvedValueOnce([]);
    expect(workbook.getWorksheet('Order Relocation')?.getRow(2).values).toEqual([undefined,'I','O','ORIG',25,0,25,0,'Confirmed']);
    const restricted=await exportReport({...makeUser(),role:'ADMIN',level:2} as never,'excel');
    const redacted=new Workbook();
    await redacted.xlsx.load(restricted.fileBuffer as never);
    expect(redacted.getWorksheet('Order Relocation')?.rowCount).toBe(2);
    (db.orderRelocation.count as jest.Mock).mockResolvedValueOnce(16);
    (db.order.findMany as jest.Mock).mockResolvedValueOnce(Array(16).fill(row));
    const pdf=await exportReport(makeUser() as never,'pdf');
    const {PDFDocument}=await import('pdf-lib');
    expect((await PDFDocument.load(new Uint8Array(pdf.fileBuffer))).getPageCount()).toBe(3);
  });
  it('exports excel report and records audit', async () => {
    mockDb.invoice.findMany.mockResolvedValueOnce([]);
    mockDb.receipt.findMany.mockResolvedValueOnce([]);
    mockDb.detail.findMany.mockResolvedValueOnce([]);
    mockDb.swift.findMany.mockResolvedValueOnce([]);

    const result = await exportReport(makeUser() as never, 'excel');

    expect(result.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(result.fileName).toMatch(/trading-ledger-report-\d{4}-\d{2}-\d{2}\.xlsx/);
    expect(result.fileBuffer.length).toBeGreaterThan(0);
    expect(result.message).toBe('报表导出已生成：当前可见范围内账单 0，收据 0，明细 0，SWIFT 0');
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'REPORT_EXPORT',
      metadata: expect.objectContaining({ format: 'excel', invoiceCount: 0 }),
    }));
  });

  it('exports pdf report with aggregated counts and records audit', async () => {
    mockDb.invoice.count.mockResolvedValueOnce(2);
    mockDb.receipt.count.mockResolvedValueOnce(3);
    mockDb.detail.count.mockResolvedValueOnce(4);
    mockDb.swift.count.mockResolvedValueOnce(5);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      {
        orderNo: 'IB-01',
        usd: 120,
        status: 'MATCHED',
        createdAt: new Date('2026-03-12T08:00:00.000Z'),
      },
    ]);

    const result = await exportReport(makeUser() as never, 'pdf');

    expect(result.contentType).toBe('application/pdf');
    expect(result.fileName).toMatch(/trading-ledger-report-\d{4}-\d{2}-\d{2}\.pdf/);
    expect(result.fileBuffer.length).toBeGreaterThan(0);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'REPORT_EXPORT',
      metadata: expect.objectContaining({
        format: 'pdf',
        invoiceCount: 2,
        receiptCount: 1,
        detailCount: 4,
        swiftCount: 5,
      }),
    }));
  });

  it('exports excel report using visible owner scope and linked receipt totals', async () => {
    mockDb.invoice.findMany.mockResolvedValueOnce([
      {
        invNo: 'INV-1',
        orders: [
          {
            amount: 100,
            receipts: [{ usd: 40 }, { usd: 10 }],
          },
          {
            amount: 50,
            receipts: [{ usd: 20 }],
          },
        ],
      },
    ]);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      {
        receiptNo: 'R-1',
        orderNo: 'IB-01',
        usd: 60,
        status: 'MATCHED',
        date: new Date('2026-03-12T00:00:00.000Z'),
      },
    ]);
    mockDb.detail.findMany.mockResolvedValueOnce([{ id: 'detail-1' }]);
    mockDb.swift.findMany.mockResolvedValueOnce([{ id: 'swift-1' }]);

    const result = await exportReport(makeUser() as never, 'excel');

    expect(mockGetOwnerVisibleIds).toHaveBeenCalledWith(expect.objectContaining({ id: 'admin-1' }));
    expect(mockDb.invoice.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({
        orders: expect.objectContaining({
          include: expect.objectContaining({
            receipts: expect.objectContaining({
              select: receiptBalanceSelect,
            }),
          }),
        }),
      }),
    }));
    expect(result.fileBuffer.length).toBeGreaterThan(0);
    expect(result.message).toBe('报表导出已生成：当前可见范围内账单 1，收据 1，明细 1，SWIFT 1');
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'REPORT_EXPORT',
      metadata: expect.objectContaining({
        format: 'excel',
        invoiceCount: 1,
        receiptCount: 1,
        detailCount: 1,
        swiftCount: 1,
      }),
    }));
  });

  it('exports excel report when receipt fallback fields are empty', async () => {
    mockDb.invoice.findMany.mockResolvedValueOnce([]);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      {
        receiptNo: '',
        orderNo: null,
        usd: 10,
        status: 'SR_Received',
        date: null,
      },
    ]);
    mockDb.detail.findMany.mockResolvedValueOnce([]);
    mockDb.swift.findMany.mockResolvedValueOnce([]);

    const result = await exportReport(makeUser() as never, 'excel');

    expect(result.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(result.fileBuffer.length).toBeGreaterThan(0);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        format: 'excel',
        receiptCount: 1,
      }),
    }));
  });

  it('exports pdf report when receipts overflow one page row budget and order number is missing', async () => {
    mockDb.invoice.count.mockResolvedValueOnce(1);
    mockDb.receipt.count.mockResolvedValueOnce(25);
    mockDb.detail.count.mockResolvedValueOnce(0);
    mockDb.swift.count.mockResolvedValueOnce(0);
    mockDb.receipt.findMany.mockResolvedValueOnce(
      Array.from({ length: 25 }, (_, index) => ({
        orderNo: index === 0 ? null : `IB-${index + 1}`,
        usd: 10 + index,
        status: 'MATCHED',
        createdAt: new Date(`2026-03-${String((index % 9) + 1).padStart(2, '0')}T08:00:00.000Z`),
      }))
    );

    const result = await exportReport(makeUser() as never, 'pdf');

    expect(result.contentType).toBe('application/pdf');
    expect(result.fileBuffer.length).toBeGreaterThan(0);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        format: 'pdf',
        receiptCount: 25,
      }),
    }));
  });
});
