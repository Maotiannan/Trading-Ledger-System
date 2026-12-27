import { ReceiptStatus, UserRole } from '@prisma/client';
import { db } from '@/lib/db';
import { recordAuditEvent } from '@/lib/audit';
import { findOrderIdByNoOrAlias } from '@/lib/order-alias-db';
import { getSystemSettingsWithDefaults } from '@/lib/system-settings';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import {
  createOrderTracker,
  deleteOrderTracker,
  listOrderTrackers,
  resolveSynchronizedOrderCustomer,
  updateOrderTracker,
} from '@/lib/order-tracker-service';

jest.mock('@/lib/db', () => ({
  db: (() => {
    const mockedDb: Record<string, unknown> = {
    $queryRaw: jest.fn(),
    user: { findMany: async () => [
      { id: 'admin-1', role: 'ADMIN', level: 1, ledgerAccess: true },
      { id: 'sales-1', role: 'SALES', level: 3, parentId: 'admin-1', ledgerAccess: true },
    ] },
    customer: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    order: {
      findUnique: jest.fn(),
    },
    orderTracker: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    receipt: {
      findMany: jest.fn(),
    },
    externalOrderSourceLink: {
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    integrationSyncConflict: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    auditLog: {
      create: jest.fn(),
    },
    };
    mockedDb.$transaction = jest.fn(async (callback: (tx: unknown) => Promise<unknown>) => (
      callback(mockedDb)
    ));
    return mockedDb;
  })(),
}));

jest.mock('@/lib/audit', () => ({
  ...jest.requireActual('@/lib/audit'),
  recordAuditEvent: jest.fn(),
}));

jest.mock('@/lib/order-alias-db', () => ({
  findOrderIdByNoOrAlias: jest.fn(),
}));

jest.mock('@/lib/user-hierarchy', () => ({
  getHierarchyScope: jest.fn(),
}));

jest.mock('@/lib/system-settings', () => ({
  getSystemSettingsWithDefaults: jest.fn(async () => ({
    ORDER_TRACKER_STATUS_OPTIONS: 'In progress,Confirmed,Canceled',
  })),
}));

function makeUser(overrides: Partial<{
  id: string;
  role: UserRole;
  level: number;
  parentId: string | null;
}> = {}) {
  return {
    id: 'sales-1',
    email: 'sales@example.com',
    name: 'Sales',
    role: UserRole.SALES,
    level: 3,
    parentId: 'admin-1',
    createdById: 'admin-1',
    ...overrides,
  };
}

const mockDb = db as unknown as {
  $queryRaw: jest.Mock;
  $transaction: jest.Mock;
  customer: { findFirst: jest.Mock; findMany: jest.Mock };
  order: { findUnique: jest.Mock };
  orderTracker: {
    findFirst: jest.Mock;
    findMany: jest.Mock;
    findUnique: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
    updateMany: jest.Mock;
  };
  receipt: { findMany: jest.Mock };
  externalOrderSourceLink: { update: jest.Mock; updateMany: jest.Mock };
  integrationSyncConflict: { findMany: jest.Mock; updateMany: jest.Mock };
  auditLog: { create: jest.Mock };
};
const mockRecordAuditEvent = recordAuditEvent as jest.Mock;
const mockFindOrderIdByNoOrAlias = findOrderIdByNoOrAlias as jest.Mock;
const mockGetHierarchyScope = getHierarchyScope as jest.Mock;
const mockGetSystemSettingsWithDefaults = getSystemSettingsWithDefaults as jest.Mock;
const syncSource = { provider: 'MU_CONTRACT' };
const manualRows = [
  { externalSourceLinks: { none: syncSource } },
  { id: { in: [] }, externalSourceLinks: { some: { ...syncSource, linkMode: 'MANUAL_ATTACHED' } } },
];
const visibleOwners = { in: ['sales-1', 'user-1'] };

describe('order-tracker-service', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockDb.$queryRaw.mockResolvedValue([]);
    mockDb.$transaction.mockImplementation(async (callback: (tx: typeof mockDb) => Promise<unknown>) => (
      callback(mockDb)
    ));
    mockGetSystemSettingsWithDefaults.mockResolvedValue({
      ORDER_TRACKER_STATUS_OPTIONS: 'In progress,Confirmed,Canceled',
    });
    mockGetHierarchyScope.mockResolvedValue({
      selfId: 'sales-1',
      ancestorIds: new Set(['admin-1']),
      descendantIds: new Set(['user-1']),
      visibleIds: new Set(['admin-1', 'sales-1', 'user-1']),
      ownerVisibleIds: new Set(['sales-1', 'user-1']),
    });
    mockRecordAuditEvent.mockResolvedValue(undefined);
    mockFindOrderIdByNoOrAlias.mockResolvedValue(null);
    mockDb.integrationSyncConflict.findMany.mockResolvedValue([]);
    mockDb.orderTracker.updateMany.mockResolvedValue({ count: 1 });
  });

  it.each([UserRole.SALES, UserRole.USER])('rejects deletion by %s before reading the target', async (role) => {
    await expect(deleteOrderTracker(makeUser({ role }), 'tracker-1')).rejects.toMatchObject({ status: 403 });
    expect(mockDb.orderTracker.findFirst).not.toHaveBeenCalled();
    expect(mockDb.orderTracker.updateMany).not.toHaveBeenCalled();
  });

  it('limits ADMIN deletion to the same visibility scope as the Orders list', async () => {
    mockDb.orderTracker.findFirst.mockResolvedValue(null);
    await expect(deleteOrderTracker(makeUser({ role: UserRole.ADMIN }), 'outside-scope')).rejects.toMatchObject({ status: 404 });
    expect(mockDb.orderTracker.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [{ id: 'outside-scope' }, expect.objectContaining({ OR: expect.arrayContaining([
        { customer: { ownerId: visibleOwners }, OR: manualRows },
      ]) })] },
    }));
    expect(mockDb.orderTracker.updateMany).not.toHaveBeenCalled();
  });

  it('archives only the tracker and records the snapshot in the same transaction', async () => {
    mockDb.orderTracker.findFirst.mockResolvedValue({
      id: 'tracker-1', orderNo: 'AB-12', normalizedOrderNo: 'ab-12', archivedAt: null,
      financeOrderId: 'finance-1', customerId: 'customer-1', piStatus: true, status: 'Confirmed',
    });
    const result = await deleteOrderTracker(makeUser({ role: UserRole.ADMIN }), 'tracker-1');
    expect(result.data.id).toBe('tracker-1');
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockDb.orderTracker.updateMany).toHaveBeenCalledWith({
      where: { id: 'tracker-1', archivedAt: null, AND: mockDb.orderTracker.findFirst.mock.calls[0][0].where.AND[1] },
      data: { archivedAt: expect.any(Date), archiveReason: 'ADMIN_DELETED',
        normalizedOrderNo: '__archived__:admin:tracker-1', updatedBy: 'sales-1' },
    });
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      action: 'ORDER_TRACKER_DELETE', actorId: 'sales-1', targetId: 'tracker-1',
      metadata: expect.objectContaining({
        before: expect.objectContaining({ orderNo: 'AB-12', financeOrderId: 'finance-1' }),
        after: expect.objectContaining({ archiveReason: 'ADMIN_DELETED' }),
      }),
    }) }));
    expect(mockDb.order.findUnique).not.toHaveBeenCalled();
    expect(mockDb.receipt.findMany).not.toHaveBeenCalled();
  });

  it('does not write a second audit for a repeated deletion', async () => {
    mockDb.orderTracker.findFirst.mockResolvedValue({ id: 'tracker-1', archivedAt: new Date() });
    await deleteOrderTracker(makeUser({ role: UserRole.ADMIN }), 'tracker-1');
    expect(mockDb.orderTracker.updateMany).not.toHaveBeenCalled();
    expect(mockDb.auditLog.create).not.toHaveBeenCalled();
  });

  it('propagates audit failure to roll back the deletion transaction', async () => {
    mockDb.orderTracker.findFirst.mockResolvedValue({ id: 'tracker-1', archivedAt: null });
    mockDb.auditLog.create.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(deleteOrderTracker(makeUser({ role: UserRole.ADMIN }), 'tracker-1')).rejects.toThrow('audit unavailable');
  });

  it('rejects editing archived trackers and non-boolean PI status values', async () => {
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({ id: 'tracker-1', archivedAt: new Date() });
    await expect(updateOrderTracker(makeUser({ role: UserRole.ADMIN }), 'tracker-1', { piStatus: true }))
      .rejects.toMatchObject({ status: 404 });
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({ id: 'tracker-1', createdBy: 'sales-1', archivedAt: null });
    await expect(updateOrderTracker(makeUser({ role: UserRole.ADMIN }), 'tracker-1', { piStatus: 'false' }))
      .rejects.toMatchObject({ status: 400 });
    expect(mockDb.orderTracker.update).not.toHaveBeenCalled();
  });

  it('does not return the stored order number in a duplicate error', async () => {
    mockDb.orderTracker.findFirst.mockResolvedValueOnce({ id: 'hidden', orderNo: 'Ab-01' });
    const result = createOrderTracker(makeUser(), { orderNo: 'AB-01' });
    await expect(result).rejects.toMatchObject({ status: 409 });
    await expect(result).rejects.not.toHaveProperty('detail.existingOrderNo');
  });

  it('allows creating an Orders-page record even when the order already exists in finance orders or aliases', async () => {
    mockFindOrderIdByNoOrAlias.mockResolvedValueOnce('finance-order-1');
    mockDb.orderTracker.findFirst.mockResolvedValueOnce(null);
    mockDb.customer.findFirst.mockResolvedValueOnce({
      id: 'customer-1',
      mark: 'PIKIN',
      orderName: 'PIKIN',
      name: 'Mamadou Dian Diallo',
      phone: '622491286',
      city: 'Conakry',
      ownerId: 'sales-1',
    });
    mockDb.orderTracker.create.mockResolvedValueOnce({
      id: 'tracker-finance-1',
      orderNo: 'PIKIN-20',
      status: 'In progress',
    });

    const result = await createOrderTracker(makeUser(), {
      orderNo: 'PIKIN-20',
      customerId: 'customer-1',
    });

    expect(result.data.id).toBe('tracker-finance-1');
    expect(mockDb.orderTracker.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        orderNo: 'PIKIN-20',
        normalizedOrderNo: 'pikin-20',
      }),
    }));
  });

  it('creates an independent Orders-page record with a customer snapshot and default status', async () => {
    mockDb.orderTracker.findFirst.mockResolvedValueOnce(null);
    mockDb.customer.findFirst.mockResolvedValueOnce({
      id: 'customer-1',
      mark: 'PIKIN',
      orderName: 'PIKIN',
      name: 'Mamadou Dian Diallo',
      phone: '622491286',
      city: 'Conakry',
      ownerId: 'sales-1',
    });
    mockDb.orderTracker.create.mockResolvedValueOnce({
      id: 'tracker-1',
      orderNo: 'PIKIN-23',
      status: 'In progress',
      piStatus: false,
      customerMark: 'PIKIN',
    });

    const result = await createOrderTracker(makeUser(), {
      orderNo: 'PIKIN-23',
      customerId: 'customer-1',
      remark: 'prepare PI',
    });

    expect(mockDb.orderTracker.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        orderNo: 'PIKIN-23',
        normalizedOrderNo: 'pikin-23',
        status: 'In progress',
        confirmedAt: null,
        remark: 'prepare PI',
        customerId: 'customer-1',
        customerMark: 'PIKIN',
        customerName: 'PIKIN',
        customerPhone: '622491286',
        createdBy: 'sales-1',
      }),
    }));
    expect(result.data.id).toBe('tracker-1');
  });

  it('records a confirmation timestamp when a record is created as Confirmed', async () => {
    mockDb.orderTracker.findFirst.mockResolvedValueOnce(null);
    mockDb.customer.findFirst.mockResolvedValueOnce({
      id: 'customer-1',
      mark: 'PIKIN',
      orderName: 'PIKIN',
      name: 'Mamadou Dian Diallo',
      phone: '622491286',
      city: 'Conakry',
      ownerId: 'sales-1',
    });
    mockDb.orderTracker.create.mockResolvedValueOnce({
      id: 'tracker-confirmed',
      orderNo: 'PIKIN-24',
      status: 'Confirmed',
    });

    await createOrderTracker(makeUser(), {
      orderNo: 'PIKIN-24',
      customerId: 'customer-1',
      status: 'Confirmed',
    });

    const createData = mockDb.orderTracker.create.mock.calls[0][0].data;
    expect(createData.confirmedAt).toBeInstanceOf(Date);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        status: 'Confirmed',
        confirmedAt: createData.confirmedAt.toISOString(),
      }),
    }));
  });

  it('infers the customer and links the visible finance order when customerId is not provided', async () => {
    mockFindOrderIdByNoOrAlias.mockResolvedValueOnce('finance-order-1');
    mockDb.orderTracker.findFirst.mockResolvedValueOnce(null);
    mockDb.order.findUnique.mockResolvedValueOnce({
      id: 'finance-order-1',
      orderNo: 'FATAKO-01',
      customerId: 'customer-fatako',
      customerMark: 'BAL2 FATAKO',
      customerName: 'FATAKO',
      customerPhone: '+224 623 63 65 09',
      customerCity: 'Conakry',
      customer: {
        id: 'customer-fatako',
        mark: 'BAL2 FATAKO',
        orderName: 'FATAKO',
        name: 'Mamadou Oury Balde',
        phone: '+224 623 63 65 09',
        city: 'Conakry',
        ownerId: 'sales-1',
      },
    });
    mockDb.orderTracker.create.mockResolvedValueOnce({
      id: 'tracker-fatako',
      orderNo: 'FATAKO-01',
      financeOrderId: 'finance-order-1',
      customerId: 'customer-fatako',
      status: 'In progress',
    });

    const result = await createOrderTracker(makeUser(), {
      orderNo: 'FATAKO-01',
    });

    expect(result.data.id).toBe('tracker-fatako');
    expect(mockDb.customer.findFirst).not.toHaveBeenCalled();
    expect(mockDb.orderTracker.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        orderNo: 'FATAKO-01',
        financeOrderId: 'finance-order-1',
        customerId: 'customer-fatako',
        customerMark: 'BAL2 FATAKO',
        customerName: 'FATAKO',
        customerPhone: '+224 623 63 65 09',
      }),
    }));
  });

  it.each(['LATEST', '', null])('reads latest bound customer MARK without reviving the snapshot (%j)', async mark => {
    mockDb.orderTracker.findMany.mockResolvedValueOnce([{ id: 'tracker', orderNo: 'ORDER-1', createdBy: 'sales-1',
      customerId: 'stable', customerMark: 'OLD', customerName: 'Snapshot name', customerCity: 'Snapshot city',
      customer: { id: 'stable', ownerId: 'sales-1', mark, name: 'New name', city: 'New city' } }]);
    mockDb.receipt.findMany.mockResolvedValueOnce([]);
    const result = await listOrderTrackers(makeUser(), { search: 'LATEST' });
    expect(result.data[0]).toMatchObject({ customerMark: mark, customerName: 'Snapshot name', customerCity: 'Snapshot city' });
    expect(mockDb.orderTracker.findMany.mock.calls[0][0].where.AND).toContainEqual({ OR: expect.arrayContaining([
      { customer: { mark: { contains: 'LATEST' } } },
      { customer: null, customerMark: { contains: 'LATEST' } },
    ]) });
  });

  it('sums deposit receipts by exact order and slash-separated composite order segments', async () => {
    mockDb.orderTracker.findMany.mockResolvedValueOnce([
      {
        id: 'tracker-1',
        orderNo: 'PIKIN-23/PIKIN-19C',
        status: 'In progress',
        confirmedAt: new Date('2026-05-15T10:00:00.000Z'),
        piStatus: false,
        remark: null,
        systemNote: null,
        customerId: 'customer-1',
        customerMark: 'PIKIN',
        customerName: 'PIKIN',
        customerPhone: '622491286',
        customerCity: 'Conakry',
        createdBy: 'sales-1',
        updatedBy: null,
        amount: 0,
        orderBalance: 0,
        createdAt: new Date('2026-05-14T00:00:00.000Z'),
        updatedAt: new Date('2026-05-14T00:00:00.000Z'),
        creator: { id: 'sales-1', email: 'sales@example.com', name: 'Sales', role: UserRole.SALES },
        customer: { id: 'customer-1', ownerId: 'sales-1', mark: 'PIKIN', orderName: 'PIKIN' },
      },
    ]);
    mockDb.receipt.findMany.mockResolvedValueOnce([
      { orderNo: 'PIKIN-23', usd: 1000, status: ReceiptStatus.SR_Received, order: null },
      { orderNo: 'OTHER-01', usd: 500, status: ReceiptStatus.SR_Received, order: null },
      { orderNo: null, usd: 300, status: ReceiptStatus.SR_Received, order: { orderNo: 'PIKIN-19C' } },
    ]);

    const result = await listOrderTrackers(makeUser(), {});

    expect(result.data).toHaveLength(1);
    expect(result.data[0].depositAmount).toBe(1300);
    expect(result.data[0].confirmedAt).toEqual(new Date('2026-05-15T10:00:00.000Z'));
    expect(result.data[0]).toEqual(expect.objectContaining({
      piCreatedAt: null,
      piOfficialAmount: null,
      piCurrency: null,
      sourceState: null,
      sourceConflict: false,
    }));
  });

  it('retains unassigned automatic PIs for a level-one root admin and excludes archives', async () => {
    mockDb.orderTracker.findMany.mockResolvedValueOnce([]);
    mockDb.receipt.findMany.mockResolvedValueOnce([]);

    await listOrderTrackers(makeUser({ id: 'admin-1', role: UserRole.ADMIN, level: 1, parentId: null }), {});

    expect(mockDb.orderTracker.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        AND: expect.arrayContaining([
          { archivedAt: null },
          expect.objectContaining({
            OR: expect.arrayContaining([
              { managedById: null, id: { notIn: [] }, externalSourceLinks: { some: syncSource } },
            ]),
          }),
        ]),
      }),
    }));
  });

  it.each([[UserRole.ADMIN, 2], [UserRole.SALES, 3], [UserRole.USER, 4]] as const)(
    'does not give %s global PI visibility or use a sync creator as owner', async (role, level) => {
      mockDb.orderTracker.findMany.mockResolvedValueOnce([]);
      mockDb.receipt.findMany.mockResolvedValueOnce([]);

      await listOrderTrackers(makeUser({ role, level }), {});

      const where = mockDb.orderTracker.findMany.mock.calls[0][0].where;
      expect(where.AND[0]).toEqual({ archivedAt: null });
      expect(where.AND[1].OR).toEqual([
        { OR: [
          { managedById: visibleOwners },
          expect.objectContaining({ managedById: null, createdBy: visibleOwners, OR: manualRows }),
        ] },
        { customer: { ownerId: visibleOwners }, OR: manualRows },
        { managedById: null, id: { notIn: [] }, customer: { ownerId: visibleOwners }, needsCustomerFix: false,
          externalSourceLinks: { some: { ...syncSource, customerMatchStatus: 'MATCHED' } } },
      ]);
    },
  );

  it('serializes synchronized PI metadata and an open source conflict without N+1 queries', async () => {
    const piCreatedAt = new Date('2026-07-18T00:30:00.000Z');
    mockDb.orderTracker.findMany.mockResolvedValueOnce([{
      id: 'tracker-source',
      orderNo: 'AB-12',
      normalizedOrderNo: 'ab-12',
      status: 'In progress',
      confirmedAt: null,
      piStatus: false,
      remark: null,
      systemNote: null,
      customerId: 'customer-1',
      customerMark: 'AB',
      customerName: 'AB',
      customerPhone: '+224 600 00 00 00',
      customerCity: 'Conakry',
      createdBy: 'sales-1',
      updatedBy: null,
      amount: 0,
      orderBalance: 0,
      createdAt: new Date('2026-07-01T00:00:00.000Z'),
      updatedAt: new Date('2026-07-18T00:00:00.000Z'),
      customer: { id: 'customer-1', ownerId: 'sales-1', mark: 'AB', orderName: 'AB' },
      externalSourceLinks: [{
        externalId: 'pi-1',
        piCreatedAt,
        officialAmount: 30040,
        currency: 'USD',
        active: true,
        customerMatchStatus: 'MATCHED',
      }],
    }]);
    mockDb.receipt.findMany.mockResolvedValueOnce([]);
    mockDb.integrationSyncConflict.findMany.mockResolvedValueOnce([{ sourcePiId: 'pi-1' }]);

    const result = await listOrderTrackers(makeUser(), {});

    expect(result.data[0]).toEqual(expect.objectContaining({
      piCreatedAt,
      piOfficialAmount: 30040,
      piCurrency: 'USD',
      sourceState: 'ACTIVE',
      sourceMatchStatus: 'MATCHED',
      sourceConflict: true,
      canResolveSourceCustomer: false,
    }));
    expect(mockDb.integrationSyncConflict.findMany).toHaveBeenCalledTimes(1);
  });

  it('lets the root admin resolve an unmatched automatic row without a business owner', async () => {
    mockDb.orderTracker.findMany.mockResolvedValueOnce([{
      id: 'tracker-unmatched',
      orderNo: 'AB-12',
      normalizedOrderNo: 'ab-12',
      status: 'In progress',
      confirmedAt: null,
      piStatus: false,
      remark: null,
      systemNote: null,
      customerId: null,
      customerMark: null,
      customerName: null,
      customerPhone: null,
      customerCity: null,
      needsCustomerFix: true,
      createdBy: 'sales-1',
      amount: 0,
      orderBalance: 0,
      createdAt: new Date(),
      customer: null,
      externalSourceLinks: [{
        externalId: 'pi-1',
        linkMode: 'SYNC_CREATED',
        active: true,
        customerMatchStatus: 'UNMATCHED',
      }],
    }]);
    mockDb.receipt.findMany.mockResolvedValueOnce([]);

    const result = await listOrderTrackers(
      makeUser({ id: 'admin-1', role: UserRole.ADMIN, level: 1, parentId: null }),
      {},
    );

    expect(result.data[0].canResolveSourceCustomer).toBe(true);
  });

  it('requires an upper ADMIN account to update PI status and system note', async () => {
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({
      id: 'tracker-1',
      createdBy: 'user-1',
      customer: { ownerId: 'sales-1' },
    });

    await expect(updateOrderTracker(makeUser(), 'tracker-1', {
      piStatus: true,
      systemNote: 'PI approved',
    })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    expect(mockDb.orderTracker.update).not.toHaveBeenCalled();
  });

  it('allows a sales-visible account to update status and remark without admin fields', async () => {
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({
      id: 'tracker-1',
      status: 'In progress',
      confirmedAt: null,
      createdBy: 'admin-1',
      customer: { ownerId: 'sales-1' },
    });
    mockDb.orderTracker.update.mockResolvedValueOnce({
      id: 'tracker-1',
      status: 'Confirmed',
      remark: 'Customer confirmed',
    });

    await updateOrderTracker(makeUser(), 'tracker-1', {
      status: 'Confirmed',
      remark: 'Customer confirmed',
    });

    expect(mockDb.orderTracker.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'tracker-1', archivedAt: null, AND: mockDb.orderTracker.findUnique.mock.calls[0][0].where.AND },
      data: expect.objectContaining({
        status: 'Confirmed',
        remark: 'Customer confirmed',
        updatedBy: 'sales-1',
      }),
    }));
    const updateData = mockDb.orderTracker.update.mock.calls[0][0].data;
    expect(updateData.confirmedAt).toBeInstanceOf(Date);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        fields: expect.arrayContaining(['status', 'confirmedAt', 'remark']),
        statusBefore: 'In progress',
        statusAfter: 'Confirmed',
        confirmedAtBefore: null,
        confirmedAtAfter: updateData.confirmedAt.toISOString(),
      }),
    }));
  });

  it('marks active or inactive source links as human-edited in the same transaction', async () => {
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({
      id: 'tracker-1',
      status: 'In progress',
      confirmedAt: null,
      createdBy: 'sales-1',
      customer: { ownerId: 'sales-1' },
    });
    mockDb.orderTracker.update.mockResolvedValueOnce({
      id: 'tracker-1',
      status: 'Confirmed',
    });

    await updateOrderTracker(makeUser(), 'tracker-1', { status: 'Confirmed' });

    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockDb.externalOrderSourceLink.updateMany).toHaveBeenCalledWith({
      where: { orderTrackerId: 'tracker-1' },
      data: {
        humanEditedAt: expect.any(Date),
        humanEditedBy: 'sales-1',
      },
    });
  });

  it('lets ADMIN resolve only an unmatched synchronized Order customer transactionally', async () => {
    const sourceLink = {
      id: 'source-link-1',
      externalId: 'pi-1',
      customerMatchStatus: 'CONFLICT',
      active: false,
    };
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({
      id: 'tracker-1', createdBy: 'sales-1',
      customerId: null,
      customerMark: null,
      customerName: null,
      customerPhone: null,
      customerCity: null,
      needsCustomerFix: true,
      externalSourceLinks: [sourceLink],
    });
    mockDb.customer.findFirst.mockResolvedValueOnce({
      id: 'customer-2',
      mark: 'AB',
      orderName: 'AB-2',
      phone: '+224 600 00 00 02',
      city: 'Conakry',
    });
    mockDb.orderTracker.update.mockResolvedValueOnce({ id: 'tracker-1', customerId: 'customer-2' });

    await resolveSynchronizedOrderCustomer(
      makeUser({ id: 'admin-1', role: UserRole.ADMIN }),
      'tracker-1',
      'customer-2',
    );

    expect(mockDb.orderTracker.update).toHaveBeenCalledWith({
      where: { id: 'tracker-1', archivedAt: null, AND: mockDb.orderTracker.findUnique.mock.calls[0][0].where.AND },
      data: {
        customerId: 'customer-2',
        customerMark: 'AB',
        customerName: 'AB-2',
        customerPhone: '+224 600 00 00 02',
        customerCity: 'Conakry',
        needsCustomerFix: false,
        updatedBy: 'admin-1',
      },
    });
    expect(mockDb.orderTracker.update.mock.calls[0][0].data).not.toHaveProperty('financeOrderId');
    expect(mockDb.externalOrderSourceLink.update).toHaveBeenCalledWith({
      where: { id: 'source-link-1', orderTrackerId: 'tracker-1', customerMatchStatus: 'CONFLICT' },
      data: {
        customerMatchStatus: 'MATCHED',
        humanEditedAt: expect.any(Date),
        humanEditedBy: 'admin-1',
      },
    });
    expect(mockDb.integrationSyncConflict.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ sourcePiId: 'pi-1', type: 'CUSTOMER_MATCH_CONFLICT' }),
      data: expect.objectContaining({ status: 'RESOLVED', resolvedBy: 'admin-1' }),
    }));
    expect(mockDb.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'ORDER_TRACKER_SOURCE_CUSTOMER_RESOLVE',
        actorId: 'admin-1',
        targetId: 'tracker-1',
        metadata: {
          sourcePiId: 'pi-1',
          before: expect.objectContaining({ customerId: null, needsCustomerFix: true }),
          after: expect.objectContaining({ customerId: 'customer-2', needsCustomerFix: false }),
        },
      }),
    });
  });

  it('limits synchronized Order customer resolution to the ADMIN hierarchy scope', async () => {
    const sourceLink = {
      id: 'source-link-1',
      externalId: 'pi-1',
      customerMatchStatus: 'UNMATCHED',
      active: true,
    };
    mockGetHierarchyScope.mockResolvedValueOnce({
      selfId: 'admin-1',
      ancestorIds: new Set(['root-admin']),
      descendantIds: new Set(['sales-1']),
      visibleIds: new Set(['root-admin', 'admin-1', 'sales-1']),
      ownerVisibleIds: new Set(['admin-1', 'sales-1']),
    });
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({
      id: 'tracker-1', createdBy: 'sales-1',
      needsCustomerFix: true,
      externalSourceLinks: [sourceLink],
    });
    mockDb.customer.findFirst.mockResolvedValueOnce(null);

    await expect(resolveSynchronizedOrderCustomer(
      makeUser({ id: 'admin-1', role: UserRole.ADMIN }),
      'tracker-1',
      'other-branch-customer',
    )).rejects.toMatchObject({ status: 404 });

    expect(mockDb.customer.findFirst).toHaveBeenCalledWith({
      where: {
        AND: [
          { id: 'other-branch-customer' },
          { ownerId: { in: ['admin-1', 'sales-1'] } },
        ],
      },
      select: expect.any(Object),
    });
    expect(mockDb.orderTracker.update).not.toHaveBeenCalled();
  });

  it.each([
    ['manual Order', makeUser({ id: 'admin-1', role: UserRole.ADMIN }), []],
    ['matched synchronized Order', makeUser({ id: 'admin-1', role: UserRole.ADMIN }), [{ id: 'link-1', customerMatchStatus: 'MATCHED' }]],
    ['non-admin account', makeUser(), [{ id: 'link-1', customerMatchStatus: 'UNMATCHED' }]],
  ])('rejects direct customer resolution for a %s', async (_label, user, externalSourceLinks) => {
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({
      id: 'tracker-1',
      needsCustomerFix: externalSourceLinks.length > 0,
      externalSourceLinks,
    });

    await expect(resolveSynchronizedOrderCustomer(user, 'tracker-1', 'customer-2'))
      .rejects.toMatchObject({ status: expect.any(Number) });

    expect(mockDb.orderTracker.update).not.toHaveBeenCalled();
    expect(mockDb.auditLog.create).not.toHaveBeenCalled();
  });

  it('clears the timestamp when a Confirmed record leaves that status', async () => {
    const previousConfirmedAt = new Date('2026-07-01T08:00:00.000Z');
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({
      id: 'tracker-1',
      status: 'Confirmed',
      confirmedAt: previousConfirmedAt,
      createdBy: 'sales-1',
      customer: { ownerId: 'sales-1' },
    });
    mockDb.orderTracker.update.mockResolvedValueOnce({ id: 'tracker-1', status: 'Canceled', confirmedAt: null });

    await updateOrderTracker(makeUser(), 'tracker-1', { status: 'Canceled' });

    expect(mockDb.orderTracker.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'Canceled', confirmedAt: null }),
    }));
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        statusBefore: 'Confirmed',
        statusAfter: 'Canceled',
        confirmedAtBefore: previousConfirmedAt.toISOString(),
        confirmedAtAfter: null,
      }),
    }));
  });

  it('preserves the timestamp when Confirmed is saved without a status transition', async () => {
    const previousConfirmedAt = new Date('2026-07-01T08:00:00.000Z');
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({
      id: 'tracker-1',
      status: 'Confirmed',
      confirmedAt: previousConfirmedAt,
      createdBy: 'sales-1',
      customer: { ownerId: 'sales-1' },
    });
    mockDb.orderTracker.update.mockResolvedValueOnce({ id: 'tracker-1', status: 'Confirmed', confirmedAt: previousConfirmedAt });

    await updateOrderTracker(makeUser(), 'tracker-1', {
      status: 'Confirmed',
      remark: 'No status change',
    });

    const updateData = mockDb.orderTracker.update.mock.calls[0][0].data;
    expect(updateData).not.toHaveProperty('confirmedAt');
    expect(mockRecordAuditEvent.mock.calls[0][0].metadata).not.toHaveProperty('statusBefore');
  });

  it('preserves the timestamp for a remark-only update', async () => {
    const previousConfirmedAt = new Date('2026-07-01T08:00:00.000Z');
    mockDb.orderTracker.findUnique.mockResolvedValueOnce({
      id: 'tracker-1',
      status: 'Confirmed',
      confirmedAt: previousConfirmedAt,
      createdBy: 'sales-1',
      customer: { ownerId: 'sales-1' },
    });
    mockDb.orderTracker.update.mockResolvedValueOnce({ id: 'tracker-1', status: 'Confirmed', confirmedAt: previousConfirmedAt });

    await updateOrderTracker(makeUser(), 'tracker-1', { remark: 'Only the remark changed' });

    expect(mockDb.orderTracker.update.mock.calls[0][0].data).not.toHaveProperty('confirmedAt');
  });
});
