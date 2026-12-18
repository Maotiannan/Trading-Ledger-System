import { db } from '@/lib/db';
import {
  customerPermissions,
  findDuplicateCustomersInScope,
  resolveCustomerUpsertTargetId,
} from '@/lib/customer-scope';

jest.mock('@/lib/db', () => ({
  db: {
    customer: {
      findMany: jest.fn(),
    },
  },
}));

const mockDb = db as unknown as {
  customer: { findMany: jest.Mock };
};

describe('customer-scope', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not treat phone-only matches as duplicate customers', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'IB',
        orderName: 'IB',
        orderNames: [{ normalizedOrderName: 'ib' }],
        name: 'Ibrahima',
        phone: '622443103',
        ownerId: 'sales-1',
        owner: { email: 'sales@example.com' },
      },
    ]);

    const result = await findDuplicateCustomersInScope('sales-1', {
      mark: 'SARA',
      name: 'Sara Diallo',
      phone: '+224 622 44 31 03',
    });

    expect(result).toEqual([]);
  });

  it('still treats MARK+NAME matches as duplicate customers even when phones differ', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'IB',
        orderName: 'IB',
        orderNames: [{ normalizedOrderName: 'ib' }],
        name: 'Ibrahima',
        phone: '622443103',
        ownerId: 'sales-1',
        owner: { email: 'sales@example.com' },
      },
    ]);

    const result = await findDuplicateCustomersInScope('sales-1', {
      mark: 'IB',
      name: 'Ibrahima',
      phone: '620000000',
    });

    expect(result).toEqual([
      expect.objectContaining({
        id: 'customer-1',
        mark: 'IB',
        name: 'Ibrahima',
      }),
    ]);
  });

  it('does not auto-resolve customer fix target from phone-only matches', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([]);

    const result = await resolveCustomerUpsertTargetId('sales-1', {
      orderName: 'TARGET',
      phone: '+224 622 44 31 03',
      companyName: null,
    });

    expect(result).toBeNull();
    expect(mockDb.customer.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        ownerId: 'sales-1',
      },
    }));
  });

  it('matches existing customer aliases while ignoring spaces for upsert resolution', async () => {
    mockDb.customer.findMany.mockResolvedValueOnce([
      {
        id: 'customer-1',
        mark: 'SDT 2',
        orderName: 'SUPER DT 2',
        orderNames: [
          { normalizedOrderName: 'superdt2' },
          { normalizedOrderName: 'mab-1' },
        ],
        name: 'Super DT',
        phone: '622443103',
        companyName: null,
      },
    ]);

    const result = await resolveCustomerUpsertTargetId('sales-1', {
      orderName: 'S U P E R D T2',
      phone: '622443103',
      companyName: null,
    });

    expect(result).toBe('customer-1');
  });
});

describe('customer directory scope', () => {
  const users = [
    ['root', 'ADMIN', 1, null], ['a', 'ADMIN', 2, 'root'], ['b', 'ADMIN', 2, 'root'],
    ['child', 'SALES', 3, 'a'], ['peer', 'SALES', 3, 'a'], ['assistant', 'USER', 4, 'child'],
  ].map(([id, role, level, parentId]) => ({
    id, role, level, parentId, ledgerAccess: true, contAccess: false, sessionVersion: 0,
    name: null, disabledAt: null, staffPolicy: null,
  })) as import('./staff/policy').Staff[];

  it('defaults to own branch downwards, not all admins or historical creators', () => {
    expect(customerPermissions(users, {id:'root'}).readIds).toHaveLength(6);
    expect(customerPermissions(users, {id:'b'}).readIds).toEqual(['b']);
    expect(customerPermissions(users, {id:'a'}).assignableIds).toEqual(['a','child','peer']);
    expect(customerPermissions(users, {id:'child'}).readIds).toEqual(['child','assistant']);
    expect(customerPermissions(users, {id:'assistant'}).writeIds).toEqual([]);
    expect(customerPermissions(users, {id:'a',sessionVersion:1}).readIds).toEqual([]);
  });

  it('limits ALL using the target branch and never promotes shared read to write', () => {
    const shared = users.map(u => ({ ...u, staffPolicy: u.id === 'root' ? {visibility:{customer:'ALL'}} : null }));
    expect(customerPermissions(shared, {id:'b'}).readIds).toContain('child');
    expect(customerPermissions(shared, {id:'b'}).writeIds).toEqual(['b']);
    shared[1].staffPolicy = {visibility:{customer:'BRANCH'}};
    expect(customerPermissions(shared, {id:'b'}).readIds).not.toContain('child');
    expect(customerPermissions(shared, {id:'child'}).readIds).toContain('peer');
  });

  it('fails closed for disabled, unlinked, Cont-only and feature-restricted viewers', () => {
    for (const override of [{disabledAt:new Date()}, {parentId:'missing'}, {ledgerAccess:false,contAccess:true}, {staffPolicy:{features:[]}}]) {
      const changed = users.map(u => u.id === 'child' ? {...u, ...override} : u);
      expect(customerPermissions(changed, {id:'child'}).readIds).toEqual([]);
    }
    const readOnly = users.map(u => u.id === 'b' ? {...u, staffPolicy:{features:['customer.read']}} : u);
    expect(customerPermissions(readOnly, {id:'b'}).assignableIds).toEqual([]);
  });
});
