import { calculateOrderBalance, findMatchingOrder, findOrCreateOrder, validateAmountTolerance } from '@/lib/matching';
import { db } from '@/lib/db';
import { findOrderIdByNoOrAlias } from '@/lib/order-alias-db';

jest.mock('@/lib/db', () => ({
  db: {
    invoice: { findFirst: jest.fn() },
    order: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
    },
  },
}));

jest.mock('@/lib/order-alias-db', () => ({
  findOrderIdByNoOrAlias: jest.fn(),
  mapOrderIdsByOrderNos: jest.fn(),
  syncOrderAliases: jest.fn(),
}));

const mockedFindMany = db.order.findMany as jest.Mock;
const mockedFindUnique = db.order.findUnique as jest.Mock;
const mockedFindOrderIdByNoOrAlias = findOrderIdByNoOrAlias as jest.Mock;

describe('matching.calculateOrderBalance', () => {
  beforeEach(() => {
    mockedFindMany.mockReset();
    mockedFindUnique.mockReset();
    mockedFindOrderIdByNoOrAlias.mockReset();
  });

  it('should include RECEIVED receipts in balance calculation', async () => {
    mockedFindUnique.mockResolvedValue({
      id: 'o1',
      amount: 100,
      receipts: [
        { id: 'r1', usd: 30, status: 'SR_Received' },
        { id: 'r2', usd: 20, status: 'RECEIVED' },
      ],
    });

    await expect(calculateOrderBalance('o1')).resolves.toBe(50);
    expect(mockedFindUnique).toHaveBeenCalled();
  });

  it('should ignore SIGNING_PENDING receipts in balance calculation', async () => {
    mockedFindUnique.mockResolvedValue({
      id: 'o1',
      amount: 100,
      receipts: [
        { id: 'r1', usd: 30, status: 'SR_Received' },
        { id: 'r2', usd: 70, status: 'SIGNING_PENDING' },
      ],
    });

    await expect(calculateOrderBalance('o1')).resolves.toBe(70);
  });

  it('should return 0 when order does not exist', async () => {
    mockedFindUnique.mockResolvedValue(null);

    await expect(calculateOrderBalance('missing')).resolves.toBe(0);
  });

  it('normalizes decimal math to cents when calculating balances', async () => {
    mockedFindUnique.mockResolvedValue({
      id: 'o-decimal',
      amount: '0.30',
      receipts: [
        { id: 'r1', usd: '0.10', status: 'SR_Received' },
        { id: 'r2', usd: '0.20', status: 'RECEIVED' },
      ],
    });

    await expect(calculateOrderBalance('o-decimal')).resolves.toBe(0);
  });
});

describe('scoped receipt order matching', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('creates a pool order instead of selecting a similar order', async () => {
    mockedFindOrderIdByNoOrAlias.mockResolvedValueOnce(null);
    jest.mocked(db.invoice.findFirst).mockResolvedValueOnce({ id: 'pool-id' } as never);
    jest.mocked(db.order.create).mockResolvedValueOnce({ id: 'new-order' } as never);
    const scope = ['sales-1'];
    await expect(findOrCreateOrder('PPM-09', 'sales-1', scope, db)).resolves.toBe('new-order');
    expect(mockedFindOrderIdByNoOrAlias).toHaveBeenCalledWith('PPM-09', expect.objectContaining({ AND: expect.any(Array) }), db);
    expect(db.order.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      invoiceId: 'pool-id', createdBy: 'sales-1', orderNo: 'PPM-09',
    }) });
    expect(mockedFindMany).not.toHaveBeenCalled();
  });

  it('uses the registered alias selected within the actor scope', async () => {
    mockedFindOrderIdByNoOrAlias.mockResolvedValueOnce('order-ab-13b');
    jest.mocked(db.order.findFirst).mockResolvedValueOnce({
      id: 'order-ab-13b', orderNo: 'AB-13B', amount: 4000, orderBalance: 0, invoice: { invNo: 'INV-13' },
    } as never);
    await expect(findMatchingOrder('ab-13b', ['sales-1'])).resolves.toEqual({
      orderId: 'order-ab-13b', orderNo: 'AB-13B', amount: 4000, orderBalance: 0, invoiceNo: 'INV-13',
    });
    expect(db.order.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'order-ab-13b', AND: expect.any(Array) }),
    }));
  });
});

describe('matching.validateAmountTolerance', () => {
  it('accepts exact +/-5 boundary without warning', () => {
    expect(validateAmountTolerance(100, 105)).toEqual({
      valid: true,
      hasWarning: false,
      message: '金额验证通过',
    });
  });

  it('warns but allows when difference is above 5 and up to 50', () => {
    expect(validateAmountTolerance(100, 106)).toEqual({
      valid: true,
      hasWarning: true,
      message: '金额差异 $6 超出正常容差(±5)，已标红但允许通过',
    });
    expect(validateAmountTolerance(100, 150)).toEqual({
      valid: true,
      hasWarning: true,
      message: '金额差异 $50 超出正常容差(±5)，已标红但允许通过',
    });
  });

  it('rejects once difference exceeds 50', () => {
    expect(validateAmountTolerance(100, 151)).toEqual({
      valid: false,
      hasWarning: true,
      message: '金额差异 $51 超过允许范围(±50)，无法通过验证',
    });
  });

  it('supports custom warning and reject thresholds', () => {
    expect(validateAmountTolerance(100, 103, { warningTolerance: 2, rejectTolerance: 4 })).toEqual({
      valid: true,
      hasWarning: true,
      message: '金额差异 $3 超出正常容差(±2)，已标红但允许通过',
    });
    expect(validateAmountTolerance(100, 105, { warningTolerance: 2, rejectTolerance: 4 })).toEqual({
      valid: false,
      hasWarning: true,
      message: '金额差异 $5 超过允许范围(±4)，无法通过验证',
    });
  });
});
