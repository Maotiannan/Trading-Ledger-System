import { receiptBalanceSelect } from '@/lib/prepayments/balance-select';
import { UserRole } from '@prisma/client';
import { db } from '@/lib/db';
import { recordAuditEvent } from '@/lib/audit';
import {
  getCustomerOrderNameHistory,
  listCustomerOwnerOptions,
  listCustomers,
} from '@/lib/customer-read-service';
import { canSalesEditExtendedCustomerFields } from '@/lib/customer-service';

jest.mock('@/lib/db', () => ({
  db: {
    user: {
      findMany: jest.fn(),
    },
    customer: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
    },
    order: {
      findMany: jest.fn(),
    },
    receipt: {
      count: jest.fn(),
      findMany: jest.fn(),
    },
  },
}));

jest.mock('@/lib/audit', () => ({
  recordAuditEvent: jest.fn(),
}));

jest.mock('@/lib/customer-service', () => ({
  canSalesEditExtendedCustomerFields: jest.fn(),
}));

function makeUser(overrides: Partial<{
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  level: number;
  parentId: string | null;
  createdById: string | null;
}> = {}) {
  return {
    id: 'admin-1',
    email: 'admin@example.com',
    name: 'Admin',
    role: UserRole.ADMIN,
    level: 1,
    parentId: null,
    createdById: null,
    ...overrides,
  };
}

const mockDb = db as unknown as {
  user: { findMany: jest.Mock };
  customer: { findMany: jest.Mock; findFirst: jest.Mock };
  order: { findMany: jest.Mock };
  receipt: { count: jest.Mock; findMany: jest.Mock };
};
const mockRecordAuditEvent = recordAuditEvent as jest.Mock;
const mockCanSalesEditExtendedCustomerFields = canSalesEditExtendedCustomerFields as jest.Mock;

describe('customer-read-service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCanSalesEditExtendedCustomerFields.mockResolvedValue(true);
    mockDb.user.findMany.mockImplementation(async ({where}) => [
      { ...makeUser(), ledgerAccess: true },
      { ...makeUser(), id: 'sales-1', email: 'sales@example.com', role: UserRole.SALES, level: 3, parentId: 'admin-1', ledgerAccess: true },
    ].filter(row => !where || where.id.in.includes(row.id)));
    mockDb.receipt.count.mockResolvedValue(0);
  });

  it('lists owner options and records audit', async () => {
    const result = await listCustomerOwnerOptions(makeUser());

    expect(result.data).toHaveLength(2);
    expect(result.message).toContain('2 个账号');
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CUSTOMER_OWNER_OPTIONS_VIEW',
      metadata: expect.objectContaining({ count: 2 }),
    }));
  });

  it('returns only self as owner option for sales user', async () => {
    const salesUser = makeUser({
      id: 'sales-1',
      email: 'sales@example.com',
      name: 'Sales',
      role: UserRole.SALES,
      level: 3,
      parentId: 'admin-1',
      createdById: 'admin-1',
    });

    const result = await listCustomerOwnerOptions(salesUser);

    expect(result.data).toEqual([
      expect.objectContaining({
        id: 'sales-1',
        email: 'sales@example.com',
        role: UserRole.SALES,
      }),
    ]);
    expect(mockDb.user.findMany).toHaveBeenCalledWith(expect.objectContaining({where: { id: { in: ['sales-1'] } }}));
  });

  it('rejects non-manager owner option reads', async () => {
    await expect(listCustomerOwnerOptions(makeUser({
      id: 'user-1',
      email: 'user@example.com',
      role: UserRole.USER,
      level: 4,
      parentId: 'sales-1',
      createdById: 'sales-1',
    }))).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      message: '无权限',
    });
  });

  it('hides extended fields for sales when setting is disabled', async () => {
    mockCanSalesEditExtendedCustomerFields.mockResolvedValueOnce(false);
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'IB',
        orderName: 'IB',
        name: 'Ibrahima',
        phone: '622443103',
        city: 'Conakry',
        companyName: 'Hidden Co',
        companyAddress: 'Address',
        companyContact: 'Private company contact',
        credit: 100,
        owner: { id: 'sales-1', email: 'sales@example.com', name: 'Sales', role: UserRole.SALES, level: 3 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
    ]);

    const result = await listCustomers(makeUser({
      id: 'sales-1',
      email: 'sales@example.com',
      role: UserRole.SALES,
      level: 3,
      parentId: 'admin-1',
      createdById: 'admin-1',
    }), { search: 'Ibrahima' });

    expect(result.data).toEqual([
      expect.objectContaining({
        companyName: null,
        companyAddress: null,
        companyContact: null,
        credit: null,
      }),
    ]);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CUSTOMER_LIST_VIEW',
      metadata: expect.objectContaining({ count: 1, showExtended: false }),
    }));
  });

  it('filters sales list using visible fields only', async () => {
    mockCanSalesEditExtendedCustomerFields.mockResolvedValueOnce(false);
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'IB',
        orderName: 'IB',
        name: 'Ibrahima',
        phone: '622443103',
        city: 'Conakry',
        companyName: 'Hidden Co',
        companyAddress: 'Secret Address',
        credit: 100,
        owner: { id: 'sales-1', email: 'sales@example.com', name: 'Sales', role: UserRole.SALES, level: 3 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
    ]);

    const result = await listCustomers(makeUser({
      id: 'sales-1',
      email: 'sales@example.com',
      role: UserRole.SALES,
      level: 3,
      parentId: 'admin-1',
      createdById: 'admin-1',
    }), { search: 'Hidden Co' });

    expect(result.data).toEqual([]);
  });

  it('keeps extended fields for sales when setting allows them', async () => {
    mockCanSalesEditExtendedCustomerFields.mockResolvedValueOnce(true);
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'IB',
        orderName: 'IB',
        name: 'Ibrahima',
        phone: '622443103',
        city: 'Conakry',
        companyName: 'Visible Co',
        companyAddress: 'Visible Address',
        credit: 100,
        owner: { id: 'sales-1', email: 'sales@example.com', name: 'Sales', role: UserRole.SALES, level: 3 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
    ]);

    const result = await listCustomers(makeUser({
      id: 'sales-1',
      email: 'sales@example.com',
      role: UserRole.SALES,
      level: 3,
      parentId: 'admin-1',
      createdById: 'admin-1',
    }), { search: 'Visible Co' });

    expect(result.data).toEqual([
      expect.objectContaining({
        companyName: 'Visible Co',
        companyAddress: 'Visible Address',
        credit: 100,
      }),
    ]);
  });

  it('returns notification email summaries from the customer list query without extra reads', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'IB',
        orderName: 'IB',
        name: 'Ibrahima',
        phone: '622443103',
        city: 'Conakry',
        companyName: null,
        companyAddress: null,
        credit: 0,
        ownerId: 'admin-1',
        notificationLanguage: 'FRENCH',
        notificationEmails: [
          { id: 'email-1', email: 'primary@example.com', isPrimary: true },
          { id: 'email-2', email: 'copy@example.com', isPrimary: false },
        ],
        owner: { id: 'admin-1', email: 'admin@example.com', name: 'Admin', role: UserRole.ADMIN, level: 1 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
    ]);

    const result = await listCustomers(makeUser(), { search: '' });

    expect(mockDb.customer.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({
        notificationEmails: expect.objectContaining({
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        }),
      }),
    }));
    expect(result.data[0]).toEqual(expect.objectContaining({
      primaryNotificationEmail: 'primary@example.com',
      notificationEmailCount: 2,
      notificationLanguage: 'FRENCH',
    }));
  });

  it('filters mark lookups while ignoring spaces', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'SDT 2',
        orderName: 'SUPER DT 2',
        orderNames: [{ orderName: 'SUPER DT 2', normalizedOrderName: 'superdt2', isPrimary: true }],
        name: 'Super DT',
        phone: '622443103',
        city: 'Conakry',
        owner: { id: 'sales-1', email: 'sales@example.com', name: 'Sales', role: UserRole.SALES, level: 3 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
      {
        id: 'customer-2',
        mark: 'MAB 1',
        orderName: 'MAB-1',
        orderNames: [{ orderName: 'MAB-1', normalizedOrderName: 'mab-1', isPrimary: true }],
        name: 'MAB',
        phone: '620000000',
        city: 'Conakry',
        owner: { id: 'sales-1', email: 'sales@example.com', name: 'Sales', role: UserRole.SALES, level: 3 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
    ]);

    const result = await listCustomers(makeUser(), { mark: 'S D T2' });

    expect(result.data).toEqual([
      expect.objectContaining({
        id: 'customer-1',
        mark: 'SDT 2',
      }),
    ]);
  });

  it('rejects non-manager customer list reads', async () => {
    await expect(listCustomers(makeUser({
      id: 'user-1',
      email: 'user@example.com',
      role: UserRole.USER,
      level: 4,
      parentId: 'sales-1',
      createdById: 'sales-1',
    }), { search: 'IB' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      message: '无权限',
    });
  });

  it('applies exact mark filter before returning customers', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'IB',
        orderName: 'IB',
        name: 'Ibrahima',
        phone: '622443103',
        city: 'Conakry',
        companyName: 'IB Co',
        companyAddress: 'Address',
        credit: 0,
        owner: { id: 'admin-1', email: 'admin@example.com', name: 'Admin', role: UserRole.ADMIN, level: 1 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
    ]);

    const result = await listCustomers(makeUser(), { mark: 'IB', search: '' });

    expect(mockDb.customer.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {ownerId: {in: ['admin-1', 'sales-1']}},
    }));
    expect(result.data).toHaveLength(1);
    expect(result.message).toContain('1 个客户');
  });

  it('lets admin search extended customer fields', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'IB',
        orderName: 'IB',
        name: 'Ibrahima',
        phone: '622443103',
        city: 'Conakry',
        companyName: 'Hidden Co',
        companyAddress: 'Secret Address',
        credit: 100,
        owner: { id: 'admin-1', email: 'admin@example.com', name: 'Admin', role: UserRole.ADMIN, level: 1 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
    ]);

    const result = await listCustomers(makeUser(), { search: 'Secret Address' });

    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toEqual(expect.objectContaining({
      companyAddress: 'Secret Address',
    }));
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CUSTOMER_LIST_VIEW',
      metadata: expect.objectContaining({ count: 1, search: 'Secret Address', showExtended: true }),
    }));
  });

  it('marks phone conflicts within the same owner scope', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'IB',
        orderName: 'IB',
        name: 'Ibrahima',
        phone: '622443103',
        city: 'Conakry',
        companyName: null,
        companyAddress: null,
        credit: 0,
        ownerId: 'sales-1',
        owner: { id: 'sales-1', email: 'sales@example.com', name: 'Sales', role: UserRole.SALES, level: 3 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
      {
        id: 'customer-2',
        mark: 'SARA',
        orderName: 'SARA',
        name: 'Sara Diallo',
        phone: '622443103',
        city: 'Conakry',
        companyName: null,
        companyAddress: null,
        credit: 0,
        ownerId: 'sales-1',
        owner: { id: 'sales-1', email: 'sales@example.com', name: 'Sales', role: UserRole.SALES, level: 3 },
        createdAt: new Date('2026-03-13T00:00:00Z'),
      },
      {
        id: 'customer-3',
        mark: 'OTHER',
        orderName: 'OTHER',
        name: 'Other Branch',
        phone: '622443103',
        city: 'Conakry',
        companyName: null,
        companyAddress: null,
        credit: 0,
        ownerId: 'sales-2',
        owner: { id: 'sales-2', email: 'sales2@example.com', name: 'Sales 2', role: UserRole.SALES, level: 3 },
        createdAt: new Date('2026-03-14T00:00:00Z'),
      },
    ]);

    const result = await listCustomers(makeUser(), { search: '' });

    expect(result.data).toEqual([
      expect.objectContaining({
        id: 'customer-1',
        phoneConflict: true,
        phoneConflictMessage: '手机号冲突，请修改',
      }),
      expect.objectContaining({
        id: 'customer-2',
        phoneConflict: true,
        phoneConflictMessage: '手机号冲突，请修改',
      }),
      expect.objectContaining({
        id: 'customer-3',
        phoneConflict: false,
      }),
    ]);
  });

  it('returns customer order-name aliases for customer management edits', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'MAB',
        orderName: 'MAB-1',
        name: 'Mamadou Aliou Barry',
        phone: '+224 620 07 11 76',
        city: 'Conakry',
        companyName: 'MAB Co',
        companyAddress: 'Address',
        credit: 0,
        ownerId: 'admin-1',
        orderNames: [
          { orderName: 'MAB-1', normalizedOrderName: 'mab-1', isPrimary: true },
          { orderName: 'MARY', normalizedOrderName: 'mary', isPrimary: false },
        ],
        owner: { id: 'admin-1', email: 'admin@example.com', name: 'Admin', role: UserRole.ADMIN, level: 1 },
        createdAt: new Date('2026-03-12T00:00:00Z'),
      },
    ]);

    const result = await listCustomers(makeUser(), { search: 'MAB' });

    expect(result.data).toEqual([
      expect.objectContaining({
        orderNames: [
          expect.objectContaining({ orderName: 'MAB-1', isPrimary: true }),
          expect.objectContaining({ orderName: 'MARY', isPrimary: false }),
        ],
      }),
    ]);
  });

  it('returns selected ORDER_NAME history and recent receipts for a visible customer', async () => {
    mockDb.customer.findFirst.mockResolvedValueOnce({
      id: 'customer-1',
      mark: 'MAB',
      orderName: 'MAB-1',
      orderNames: [
        { orderName: 'MAB-1', normalizedOrderName: 'mab-1', isPrimary: true },
        { orderName: 'MARY', normalizedOrderName: 'mary', isPrimary: false },
      ],
    });
    mockDb.order.findMany.mockResolvedValueOnce([
      {
        id: 'order-1',
        orderNo: 'MAB-1-10',
        amount: 1000,
        orderBalance: 250,
        invoice: { invNo: 'L25MH090001', shipDate: new Date('2026-04-20T00:00:00Z'), releaseDate: new Date('2026-05-01T00:00:00Z') },
        createdAt: new Date('2026-05-07T00:00:00Z'),
      },
      {
        id: 'order-2',
        orderNo: 'MARY-01',
        amount: 500,
        orderBalance: 0,
        invoice: { invNo: 'L25MH090002' },
        createdAt: new Date('2026-05-08T00:00:00Z'),
      },
    ]);
    mockDb.receipt.count.mockResolvedValueOnce(1);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      {
        id: 'receipt-1',
        receiptNo: '0001001',
        orderNo: 'MAB-1-10',
        invNo: 'L25MH090001',
        usd: 750,
        status: 'RECEIVED',
        date: new Date('2026-05-07T00:00:00Z'),
        createdAt: new Date('2026-05-07T00:00:00Z'),
      },
    ]);

    const result = await getCustomerOrderNameHistory(makeUser(), {
      customerId: 'customer-1',
      orderName: 'MAB-1',
    });

    expect(result.data.orders).toEqual([
      {
        id: 'order-1',
        orderNo: 'MAB-1-10',
        invNo: 'L25MH090001',
        amount: 1000,
        outstanding: 250,
      },
    ]);
    expect(result.data.receipts).toEqual([
      expect.objectContaining({
        id: 'receipt-1',
        receiptNo: '0001001',
        status: 'RECEIVED',
      }),
    ]);
    expect(result.data.orderPagination).toEqual({ page: 1, pageSize: 10, totalItems: 1, totalPages: 1 });
    expect(result.data.receiptPagination).toEqual({ page: 1, pageSize: 10, totalItems: 1, totalPages: 1 });
    expect(mockDb.customer.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ AND: expect.arrayContaining([{ id: 'customer-1' }, {ownerId: {in: ['admin-1', 'sales-1']}}]) }),
    }));
  });

  it('uses the shared live balance formula when the stored order balance is stale', async () => {
    mockDb.customer.findFirst.mockResolvedValueOnce({
      id: 'customer-1',
      mark: 'SUPER DT2',
      orderName: 'SUPER DT2',
      orderNames: [{ orderName: 'SUPER DT2', normalizedOrderName: 'superdt2', isPrimary: true }],
    });
    mockDb.order.findMany.mockResolvedValueOnce([
      {
        id: 'order-1',
        orderNo: 'SUPER DT2-07',
        amount: 28674,
        orderBalance: 38674,
        receipts: [
          { usd: 10000, status: 'RECEIVED' },
          { usd: 15000, status: 'Bank_Transfer' },
          { usd: 999, status: 'SIGNING_PENDING' },
        ],
        invoice: { invNo: 'L26MH070001', shipDate: null, releaseDate: null },
        createdAt: new Date('2026-07-02T00:00:00Z'),
      },
    ]);
    mockDb.receipt.findMany.mockResolvedValueOnce([]);

    const result = await getCustomerOrderNameHistory(makeUser(), {
      customerId: 'customer-1',
      orderName: 'SUPER DT2',
    });

    expect(result.data.orders[0].outstanding).toBe(3674);
    expect(mockDb.order.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({
        receipts: {
          select: receiptBalanceSelect,
        },
      }),
    }));
  });

  it('matches composite order history and formats non-Date receipt dates', async () => {
    mockDb.customer.findFirst.mockResolvedValueOnce({
      id: 'customer-1',
      mark: 'PIKIN',
      orderName: 'PIKIN',
      orderNames: [{ orderName: 'PIKIN', normalizedOrderName: 'pikin', isPrimary: true }],
    });
    mockDb.order.findMany.mockResolvedValueOnce([
      {
        id: 'order-1',
        orderNo: 'PIKIN-20/PIKIN-21',
        amount: '2500',
        orderBalance: '0',
        invoice: null,
        createdAt: new Date('2026-05-07T00:00:00Z'),
      },
      {
        id: 'order-2',
        orderNo: null,
        amount: 100,
        orderBalance: 100,
        invoice: { invNo: 'L25MH090099' },
        createdAt: new Date('2026-05-08T00:00:00Z'),
      },
    ]);
    mockDb.receipt.count.mockResolvedValueOnce(2);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      {
        id: 'receipt-1',
        receiptNo: '0001002',
        orderNo: 'PIKIN-20/PIKIN-21',
        invNo: null,
        usd: '2500',
        status: 'RECEIVED',
        date: '2026-05-07T10:12:30.000Z',
        createdAt: new Date('2026-05-07T10:12:30Z'),
      },
      {
        id: 'receipt-2',
        receiptNo: '0001003',
        orderNo: 'PIKIN-22',
        invNo: null,
        usd: 100,
        status: 'PENDING',
        date: null,
        createdAt: new Date('2026-05-08T10:12:30Z'),
      },
    ]);

    const result = await getCustomerOrderNameHistory(makeUser(), {
      customerId: ' customer-1 ',
      orderName: ' PIKIN ',
    });

    expect(result.data.orders).toEqual([
      {
        id: 'order-1',
        orderNo: 'PIKIN-20/PIKIN-21',
        invNo: null,
        amount: 2500,
        outstanding: 0,
      },
    ]);
    expect(result.data.receipts).toEqual([
      expect.objectContaining({ id: 'receipt-1', date: '2026-05-07', usd: 2500, createdAt: '2026-05-07T10:12:30.000Z' }),
      expect.objectContaining({ id: 'receipt-2', date: null, usd: 100, createdAt: '2026-05-08T10:12:30.000Z' }),
    ]);
    expect(result.message).toContain('1 条订单');
  });



  it('sorts and paginates ORDER_NAME history independently from recent receipts', async () => {
    mockDb.customer.findFirst.mockResolvedValueOnce({
      id: 'customer-1',
      mark: 'MAB',
      orderName: 'MAB-1',
      orderNames: [{ orderName: 'MAB-1', normalizedOrderName: 'mab-1', isPrimary: true }],
    });
    mockDb.order.findMany.mockResolvedValueOnce([
      { id: 'active-ship', orderNo: 'MAB-1-20', amount: 100, orderBalance: 50, invoice: { invNo: 'SHIP', shipDate: new Date('2026-06-20T00:00:00Z'), releaseDate: null }, createdAt: new Date('2026-06-01T00:00:00Z') },
      { id: 'active-empty-large', orderNo: 'MAB-1-10', amount: 100, orderBalance: 90, invoice: { invNo: 'EMPTY', shipDate: null, releaseDate: null }, createdAt: new Date('2026-06-01T00:00:00Z') },
      { id: 'active-empty-small', orderNo: 'MAB-1-11', amount: 100, orderBalance: 20, invoice: { invNo: 'EMPTY2', shipDate: null, releaseDate: null }, createdAt: new Date('2026-06-01T00:00:00Z') },
      { id: 'active-release-new', orderNo: 'MAB-1-30', amount: 100, orderBalance: 40, invoice: { invNo: 'REL', shipDate: new Date('2026-01-01T00:00:00Z'), releaseDate: new Date('2026-06-25T00:00:00Z') }, createdAt: new Date('2026-06-01T00:00:00Z') },
      { id: 'low-empty', orderNo: 'MAB-1-40', amount: 100, orderBalance: 8, invoice: { invNo: 'LOW', shipDate: null, releaseDate: null }, createdAt: new Date('2026-06-01T00:00:00Z') },
      { id: 'low-release', orderNo: 'MAB-1-41', amount: 100, orderBalance: 5, invoice: { invNo: 'LOWREL', shipDate: null, releaseDate: new Date('2026-06-30T00:00:00Z') }, createdAt: new Date('2026-06-01T00:00:00Z') },
    ]);
    mockDb.receipt.count.mockResolvedValueOnce(2);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      { id: 'receipt-new', receiptNo: '0001002', orderNo: 'MAB-1-10', invNo: 'EMPTY', usd: 10, status: 'RECEIVED', date: null, createdAt: new Date('2026-06-10T00:00:00Z') },
      { id: 'receipt-old', receiptNo: '0001001', orderNo: 'MAB-1-20', invNo: 'SHIP', usd: 20, status: 'RECEIVED', date: null, createdAt: new Date('2026-06-01T00:00:00Z') },
    ]);

    const result = await getCustomerOrderNameHistory(makeUser(), {
      customerId: 'customer-1',
      orderName: 'MAB-1',
      orderPage: 2,
      orderPageSize: 5,
      receiptPage: 1,
      receiptPageSize: 5,
      defaultOrderPageSize: 10,
      defaultReceiptPageSize: 10,
    });

    expect(result.data.orders.map((row) => row.id)).toEqual(['low-release']);
    expect(result.data.orderPagination).toEqual({ page: 2, pageSize: 5, totalItems: 6, totalPages: 2 });
    expect(result.data.receiptPagination).toEqual({ page: 1, pageSize: 5, totalItems: 2, totalPages: 1 });
    expect(mockDb.receipt.findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: 0,
      take: 5,
    }));
  });

  it('rejects invalid customer order history requests', async () => {
    await expect(getCustomerOrderNameHistory(makeUser(), {
      customerId: '',
      orderName: 'MAB-1',
    })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      status: 400,
      message: '缺少客户或ORDER_NAME',
    });
    expect(mockDb.customer.findFirst).not.toHaveBeenCalled();
  });

  it('rejects inaccessible customer order history requests', async () => {
    mockDb.customer.findFirst.mockResolvedValueOnce(null);

    await expect(getCustomerOrderNameHistory(makeUser(), {
      customerId: 'customer-404',
      orderName: 'MAB-1',
    })).rejects.toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
      status: 404,
      message: '客户不存在或无权限',
    });
  });

  it('rejects order-name history when the ORDER_NAME is not owned by that customer', async () => {
    mockDb.customer.findFirst.mockResolvedValueOnce({
      id: 'customer-1',
      mark: 'MAB',
      orderName: 'MAB-1',
      orderNames: [{ orderName: 'MAB-1', normalizedOrderName: 'mab-1', isPrimary: true }],
    });

    await expect(getCustomerOrderNameHistory(makeUser(), {
      customerId: 'customer-1',
      orderName: 'MARY',
    })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      status: 400,
      message: 'ORDER_NAME不属于该客户',
    });
    expect(mockDb.order.findMany).not.toHaveBeenCalled();
  });

  it('rejects non-manager customer order history reads', async () => {
    await expect(getCustomerOrderNameHistory(makeUser({
      id: 'user-1',
      email: 'user@example.com',
      role: UserRole.USER,
      level: 4,
      parentId: 'sales-1',
      createdById: 'sales-1',
    }), {
      customerId: 'customer-1',
      orderName: 'MAB-1',
    })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      message: '无权限',
    });
  });
});
