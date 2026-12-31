import { UserRole } from '@prisma/client';
import { db } from '@/lib/db';
import { hashPassword, verifyPassword } from '@/lib/auth';
import { recordAuditEventInTransaction } from '@/lib/audit';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import {
  changeCurrentUserPassword,
  createManagedUser,
  deleteManagedUser,
  resetManagedUserPassword,
  updateManagedUserRole,
} from '@/lib/auth-service';

jest.mock('@/lib/db', () => ({
  db: {
    user: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
    },
    invoice: { updateMany: jest.fn() },
    order: { updateMany: jest.fn() },
    receipt: { updateMany: jest.fn() },
    receiptHistory: { updateMany: jest.fn() },
    detail: { updateMany: jest.fn() },
    detailHistory: { updateMany: jest.fn() },
    swift: { updateMany: jest.fn() },
    customer: { updateMany: jest.fn() },
    deletionRequest: { updateMany: jest.fn() },
    auditLog: { updateMany: jest.fn() },
    orderTracker: { updateMany: jest.fn() },
    integrationSyncState: { updateMany: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  },
}));

jest.mock('@/lib/auth', () => ({
  hashPassword: jest.fn(),
  verifyPassword: jest.fn(),
}));

jest.mock('@/lib/audit', () => ({
  recordAuditEvent: jest.fn(),
  recordAuditEventInTransaction: jest.fn(),
}));

jest.mock('@/lib/user-hierarchy', () => ({
  getHierarchyScope: jest.fn(),
}));

function makeUser(overrides: Partial<{
  id: string;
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
  user: {
    findUnique: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
    updateMany: jest.Mock;
    delete: jest.Mock;
  };
  invoice: { updateMany: jest.Mock };
  order: { updateMany: jest.Mock };
  receipt: { updateMany: jest.Mock };
  receiptHistory: { updateMany: jest.Mock };
  detail: { updateMany: jest.Mock };
  detailHistory: { updateMany: jest.Mock };
  swift: { updateMany: jest.Mock };
  customer: { updateMany: jest.Mock };
  deletionRequest: { updateMany: jest.Mock };
  auditLog: { updateMany: jest.Mock };
  orderTracker: { updateMany: jest.Mock };
  integrationSyncState: { updateMany: jest.Mock };
  $transaction: jest.Mock;
};

const mockHashPassword = hashPassword as jest.Mock;
const mockVerifyPassword = verifyPassword as jest.Mock;
const mockGetHierarchyScope = getHierarchyScope as jest.Mock;

describe('auth-service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDb.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback(mockDb));
    mockGetHierarchyScope.mockResolvedValue({
      ownerVisibleIds: new Set(['admin-1', 'sales-parent']),
      descendantIds: new Set(['sales-child', 'user-child']),
    });
    mockHashPassword.mockResolvedValue('hashed-password');
    mockVerifyPassword.mockResolvedValue(true);
    (db.$queryRaw as jest.Mock).mockResolvedValue([
      {...makeUser(),ledgerAccess:true},
      {id:'sales-parent',parentId:'admin-1',level:2,role:'ADMIN'},
      {id:'user-child',parentId:'admin-1',level:4,role:'USER'},
    ]);
    mockDb.user.updateMany.mockResolvedValue({ count: 1 });
  });

  it('creates managed user in transaction and records audit', async () => {
    mockDb.user.findUnique
      .mockResolvedValueOnce({ id: 'sales-parent', level: 2, role: UserRole.ADMIN })
      .mockResolvedValueOnce(null);
    mockDb.user.create.mockResolvedValueOnce({
      id: 'sales-child',
      email: 'sales@example.com',
      name: 'Sales',
      role: UserRole.SALES,
      level: 3,
      parentId: 'sales-parent',
      createdAt: new Date('2026-03-11T00:00:00.000Z'),
      createdById: 'admin-1',
    });

    const result = await createManagedUser(makeUser(), {
      email: 'sales@example.com',
      password: 'Sales@2026!',
      role: UserRole.SALES,
      parentId: 'sales-parent',
      name: 'Sales',
    });

    expect(mockDb.user.create).toHaveBeenCalled();
    expect(result.data.role).toBe(UserRole.SALES);
    expect(recordAuditEventInTransaction).toHaveBeenCalledWith(mockDb, expect.objectContaining({
      action: 'USER_CREATE',
      targetType: 'USER',
      targetId: 'sales-child',
    }));
  });

  it('updates managed user role and records previous role metadata', async () => {
    mockDb.user.findUnique.mockResolvedValueOnce({
      id: 'user-child',
      email: 'user@example.com',
      name: 'User',
      role: UserRole.USER,
      level: 4,
      createdById: 'sales-child',
    });
    mockDb.user.update.mockResolvedValueOnce({
      id: 'user-child',
      email: 'user@example.com',
      name: 'User',
      role: UserRole.SALES,
      level: 3,
      parentId: 'admin-1',
      createdAt: new Date('2026-03-11T00:00:00.000Z'),
      createdById: 'sales-child',
    });

    const result = await updateManagedUserRole(makeUser(), {
      userId: 'user-child',
      role: UserRole.SALES,
    });

    expect(result.data.role).toBe(UserRole.SALES);
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(recordAuditEventInTransaction).toHaveBeenCalledWith(expect.objectContaining({ auditLog: mockDb.auditLog }), expect.objectContaining({
      action: 'USER_ROLE_UPDATE',
      metadata: expect.objectContaining({ previousRole: UserRole.USER, nextRole: UserRole.SALES }),
    }));
  });

  it('disables subordinate user without changing business ownership or history', async () => {
    mockDb.user.findUnique.mockResolvedValueOnce({
      id: 'user-child',
      email: 'user@example.com',
      name: 'User',
      role: UserRole.USER,
      level: 4,
      createdById: 'sales-child',
    });

    await deleteManagedUser(makeUser(), 'user-child');

    expect(mockDb.user.update).toHaveBeenCalledWith({ where: { id: 'user-child' },
      data: { disabledAt: expect.any(Date), sessionVersion: { increment: 1 } } });
    for (const model of ['invoice', 'order', 'receipt', 'receiptHistory', 'detail', 'detailHistory',
      'swift', 'customer', 'deletionRequest', 'auditLog', 'orderTracker', 'integrationSyncState'] as const) {
      expect(mockDb[model].updateMany).not.toHaveBeenCalled();
    }
    expect(mockDb.user.delete).not.toHaveBeenCalled();
    expect(recordAuditEventInTransaction).toHaveBeenCalledWith(mockDb, expect.objectContaining({
      action: 'user.disabled',
      targetId: 'user-child',
    }));
  });

  it('rejects management after a concurrent change of branch', async () => {
    mockDb.user.findUnique.mockResolvedValueOnce({id:'user-child',level:4});
    (db.$queryRaw as jest.Mock).mockResolvedValueOnce([
      {...makeUser(),ledgerAccess:true},{id:'user-child',parentId:'elsewhere',level:4,role:'USER'},
    ]);
    await expect(resetManagedUserPassword(makeUser(),{userId:'user-child',password:'temporary-test'}))
      .rejects.toMatchObject({status:403});
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });

  it('resets subordinate password and records audit', async () => {
    mockDb.user.findUnique.mockResolvedValueOnce({
      id: 'user-child',
      email: 'user@example.com',
      level: 4,
    });

    await resetManagedUserPassword(makeUser(), {
      userId: 'user-child',
      password: 'Reset@2026!',
    });

    expect(mockDb.user.update).toHaveBeenCalledWith({ where: { id: 'user-child' }, data: { password: 'hashed-password', sessionVersion: { increment: 1 } } });
    expect(recordAuditEventInTransaction).toHaveBeenCalledWith(mockDb, expect.objectContaining({ action: 'USER_PASSWORD_RESET' }));
  });

  it('changes current user password after verifying old password', async () => {
    mockDb.user.findUnique.mockResolvedValueOnce({ id: 'admin-1', password: 'legacy-hash' });

    await changeCurrentUserPassword(makeUser(), {
      oldPassword: 'Old@2026!',
      newPassword: 'New@2026!',
    });

    expect(mockVerifyPassword).toHaveBeenCalledWith('Old@2026!', 'legacy-hash');
    expect(mockDb.user.updateMany).toHaveBeenCalledWith({ where: { id: 'admin-1', password: 'legacy-hash', disabledAt: null },
      data: { password: 'hashed-password', sessionVersion: { increment: 1 } } });
    expect(recordAuditEventInTransaction).toHaveBeenCalledWith(mockDb, expect.objectContaining({ action: 'USER_PASSWORD_CHANGE' }));
  });
});
