jest.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      async json() {
        return body;
      },
    }),
  },
}));

type MockCurrentUser = {
  id: string;
  email: string;
  name: string;
  role: 'ADMIN' | 'SALES' | 'USER';
  level: number;
  parentId: string | null;
  createdById: string | null;
};

let mockCurrentUser: MockCurrentUser = {
  id: 'admin-1',
  email: 'admin@example.com',
  name: 'Admin',
  role: 'ADMIN',
  level: 1,
  parentId: null,
  createdById: null,
};

jest.mock('@/lib/route-auth', () => ({
  withAuth: (handler: (request: Request, currentUser: unknown) => Promise<unknown>) => {
    return (request: Request) => handler(request, mockCurrentUser);
  },
}));

jest.mock('@/lib/receipt-service', () => ({
  createReceiptRecord: jest.fn(),
  markReceiptReceived: jest.fn(),
  updateReceiptRecord: jest.fn(),
}));

jest.mock('@/lib/receipt-edit-request-service', () => ({
  requestReceiptEdit: jest.fn(),
  reviewReceiptEdit: jest.fn(),
  listReceiptEditRequests: jest.fn(),
}));

jest.mock('@/lib/balance-transfer-reversal-service', () => ({
  reverseTransferReceipt: jest.fn(),
}));

jest.mock('@/lib/ocr', () => ({ recognizeReceipt: jest.fn() }));
jest.mock('@/lib/ocr-input', () => ({ toOcrDataUrl: jest.fn(async () => 'data:image/png;base64,test') }));
jest.mock('@/lib/rate-limit', () => ({ enforceRateLimit: jest.fn() }));
jest.mock('@/lib/uploaded-asset-service', () => ({ stageUploadedAsset: jest.fn() }));

jest.mock('@/lib/db', () => ({
  db: {
    receipt: {
      findMany: jest.fn(),
    },
  },
}));

jest.mock('@/lib/user-hierarchy', () => ({
  getHierarchyScope: jest.fn(async () => ({ ownerVisibleIds: new Set(['admin-1']) })),
}));

jest.mock('@/lib/resource-visibility', () => ({
  buildReceiptVisibilityWhere: jest.fn(() => ({ createdById: { in: ['admin-1'] } })),
}));

jest.mock('@/lib/text-search', () => ({
  filterRowsBySearch: jest.fn((rows) => rows),
}));

jest.mock('@/lib/receipt-balance', () => ({
  buildReceiptBalanceAfterMap: jest.fn(() => new Map()),
}));

import type { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/receipt/route';
import { listReceiptEditRequests, requestReceiptEdit, reviewReceiptEdit } from '@/lib/receipt-edit-request-service';
import { db } from '@/lib/db';
import { updateReceiptRecord } from '@/lib/receipt-service';
import { reverseTransferReceipt } from '@/lib/balance-transfer-reversal-service';
import { recognizeReceipt } from '@/lib/ocr';
import { stageUploadedAsset } from '@/lib/uploaded-asset-service';

const mockRequestReceiptEdit = requestReceiptEdit as jest.Mock;
const mockReviewReceiptEdit = reviewReceiptEdit as jest.Mock;
const mockListReceiptEditRequests = listReceiptEditRequests as jest.Mock;
const mockUpdateReceiptRecord = updateReceiptRecord as jest.Mock;
const mockReverseTransferReceipt = reverseTransferReceipt as jest.Mock;
const mockDbReceiptFindMany = (db.receipt.findMany as jest.Mock);

function buildJsonRequest(payload: Record<string, unknown>) {
  return {
    headers: {
      get(name: string) {
        return name.toLowerCase() === 'content-type' ? 'application/json' : null;
      },
    },
    async text() {
      return JSON.stringify(payload);
    },
  } as never;
}

describe('receipt route edit-approval actions', () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockCurrentUser = {
      id: 'admin-1',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'ADMIN',
      level: 1,
      parentId: null,
      createdById: null,
    };
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it.each([true, false])('returns OCR deposit flag %s without overriding recognition', async (isDeposit) => {
    (recognizeReceipt as jest.Mock).mockResolvedValueOnce({ orderNo: 'TEST-02', usd: 500, isDeposit });
    (stageUploadedAsset as jest.Mock).mockResolvedValueOnce({ path: '/synthetic/receipt.png', name: 'receipt.png' });
    const formData = new FormData();
    formData.set('action', 'recognize');
    formData.set('file', new File(['synthetic'], 'receipt.png', { type: 'image/png' }));
    const response = await POST({
      headers: { get: (name: string) => name === 'content-type' ? 'multipart/form-data' : null },
      formData: async () => formData,
    } as unknown as NextRequest);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true,
      data: { ocrResult: { orderNo: 'TEST-02', usd: 500, isDeposit } },
    });
  });

  it('submits request-edit through the receipt edit request service', async () => {
    mockCurrentUser = {
      id: 'sales-1',
      email: 'sales@example.com',
      name: 'Sales',
      role: 'SALES',
      level: 3,
      parentId: 'admin-1',
      createdById: 'admin-1',
    };
    mockRequestReceiptEdit.mockResolvedValueOnce({
      data: { id: 'req-1', status: 'PENDING' },
      message: '收据修改申请已提交，等待管理员同意',
    });

    const response = await POST(buildJsonRequest({
      action: 'request-edit',
      receiptId: 'receipt-1',
      data: {
        receiptNo: '0001002',
        date: '2026-05-04',
        orderNo: 'MAB-2-10',
        invNo: 'INV-2',
        customerMark: 'MAB-2',
        payer: 'BETA',
        tel: '456',
      },
    }));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(mockRequestReceiptEdit).toHaveBeenCalledWith({
      currentUser: expect.objectContaining({ id: 'sales-1', role: 'SALES' }),
      receiptId: 'receipt-1',
      data: {
        receiptNo: '0001002',
        date: '2026-05-04',
        orderNo: 'MAB-2-10',
        invNo: 'INV-2',
        customerMark: 'MAB-2',
        payer: 'BETA',
        tel: '456',
      },
    });
    expect(json.success).toBe(true);
    expect(json.message).toBe('收据修改申请已提交，等待管理员同意');
  });

  it('submits an admin receipt draft update through the transactional receipt service', async () => {
    mockUpdateReceiptRecord.mockResolvedValueOnce({
      data: { id: 'receipt-signing', status: 'SIGNING_PENDING' },
    });

    const response = await POST(buildJsonRequest({
      action: 'update',
      receiptId: 'receipt-signing',
      expectedBalanceTransferId: 'transfer-1',
      data: {
        receiptNo: '0010010',
        date: '2026-08-26',
        orderNo: 'PIKIN-20',
        invNo: 'INV-2',
        customerMark: 'PIKIN',
        payer: 'Mamadou Dian Diallo "PIKIN"',
        tel: '222',
      },
    }));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(mockUpdateReceiptRecord).toHaveBeenCalledWith({
      currentUser: expect.objectContaining({ id: 'admin-1', role: 'ADMIN' }),
      receiptId: 'receipt-signing',
      payload: {
        receiptNo: '0010010',
        date: '2026-08-26',
        orderNo: 'PIKIN-20',
        invNo: 'INV-2',
        customerMark: 'PIKIN',
        payer: 'Mamadou Dian Diallo "PIKIN"',
        tel: '222',
      },
      imagePath: null,
      imageName: null,
      expectedBalanceTransferId: 'transfer-1',
    });
    expect(json).toEqual({
      success: true,
      data: { id: 'receipt-signing', status: 'SIGNING_PENDING' },
      message: '修改已完成',
    });
  });

  it('submits review-edit through the receipt edit review service', async () => {
    mockReviewReceiptEdit.mockResolvedValueOnce({
      message: '收据修改申请已通过',
    });

    const response = await POST(buildJsonRequest({
      action: 'review-edit',
      requestId: 'req-1',
      decision: 'approve',
      comment: 'ok',
      expectedBalanceTransferId: 'transfer-1',
    }));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(mockReviewReceiptEdit).toHaveBeenCalledWith({
      currentUser: expect.objectContaining({ id: 'admin-1', role: 'ADMIN' }),
      requestId: 'req-1',
      decision: 'approve',
      comment: 'ok',
      expectedBalanceTransferId: 'transfer-1',
    });
    expect(json.success).toBe(true);
    expect(json.message).toBe('收据修改申请已通过');
  });

  it('reverses a linked system transfer using only the receipt ID', async () => {
    mockReverseTransferReceipt.mockResolvedValueOnce({
      message: '余额转移已撤销',
      alreadyReversed: false,
    });

    const response = await POST(buildJsonRequest({
      action: 'reverse-transfer',
      receiptId: 'transfer-receipt-1',
      amount: 999999,
      fromOrderId: 'browser-must-not-control-this',
    }));
    const json = await response.json();

    expect(mockReverseTransferReceipt).toHaveBeenCalledWith({
      currentUser: expect.objectContaining({ id: 'admin-1', role: 'ADMIN' }),
      receiptId: 'transfer-receipt-1',
    });
    expect(json).toEqual(expect.objectContaining({
      success: true,
      message: '余额转移已撤销',
    }));
  });

  it('lists edit requests through list-edit-requests action', async () => {
    mockListReceiptEditRequests.mockResolvedValueOnce([
      {
        id: 'req-1',
        receiptId: 'receipt-1',
        status: 'PENDING',
        requestedBy: 'sales-1',
        requestedByName: 'Sales',
        approvedBy: null,
        approvedByName: null,
        requestedAt: '2026-05-04T00:00:00.000Z',
        reviewedAt: null,
        beforeSnapshot: {
          receiptNo: '0001001',
          date: null,
          invNo: 'INV-1',
          customerMark: 'MAB-1',
          payer: 'ALPHA',
          tel: '123',
        },
        afterSnapshot: {
          receiptNo: '0001002',
          date: '2026-05-04',
          invNo: 'INV-2',
          customerMark: 'MAB-2',
          payer: 'BETA',
          tel: '456',
        },
        reviewComment: null,
      },
    ]);

    const response = await POST(buildJsonRequest({
      action: 'list-edit-requests',
    }));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(mockListReceiptEditRequests).toHaveBeenCalledWith(expect.objectContaining({
      id: 'admin-1',
      role: 'ADMIN',
    }));
    expect(json.success).toBe(true);
    expect(json.data).toHaveLength(1);
  });

  it('rejects malformed request-edit payloads before calling the service', async () => {
    mockCurrentUser = {
      id: 'sales-1',
      email: 'sales@example.com',
      name: 'Sales',
      role: 'SALES',
      level: 3,
      parentId: 'admin-1',
      createdById: 'admin-1',
    };

    const response = await POST(buildJsonRequest({
      action: 'request-edit',
      receiptId: 'receipt-1',
      data: {
        receiptNo: '0001002',
        date: 20260504,
        invNo: 'INV-2',
        customerMark: 'MAB-2',
        payer: 'BETA',
        tel: '456',
      },
    }));
    const json = await response.json();

    expect(response.status).toBe(400);
    expect(mockRequestReceiptEdit).not.toHaveBeenCalled();
    expect(json.success).toBe(false);
  });

  it('applies multiple status filters in receipt list queries', async () => {
    mockDbReceiptFindMany.mockResolvedValueOnce([]);

    const response = await GET({ url: 'http://localhost/api/receipt?status=SR_Received&status=Waiting_SWIFT' } as unknown as NextRequest);
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(mockDbReceiptFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        AND: expect.arrayContaining([
          { createdById: { in: ['admin-1'] } },
          { status: { in: ['SR_Received', 'Waiting_SWIFT'] }, NOT: { generatedByBalanceTransfer: { is: { state: 'VOIDED' } } } },
        ]),
      }),
    }));
    expect(json.success).toBe(true);
  });

  it('returns only a boolean system-transfer marker instead of the relation object', async () => {
    mockDbReceiptFindMany
      .mockResolvedValueOnce([{
        id: 'transfer-receipt-1',
        orderId: null,
        order: null,
        generatedByBalanceTransfer: { id: 'transfer-1' },
      }])
      .mockResolvedValueOnce([]);

    const response = await GET({ url: 'http://localhost/api/receipt' } as unknown as NextRequest);
    const json = await response.json();

    expect(json.data[0].isSystemTransfer).toBe(true);
    expect(json.data[0].generatedByBalanceTransfer).toBeUndefined();
  });
});
