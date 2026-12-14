/** @jest-environment node */
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteCustomerCompanyFile } from './customer-company-file-service';
import { restoreRecoveryEntry, purgeExpiredRecoveryEntries } from './recovery-service';
import type { CurrentUser } from './request-auth';

jest.mock('@/lib/db', () => ({ get db() { return mockTx; } }));
jest.mock('@/lib/transaction', () => ({ runInTransaction: transaction, runFinancialTransaction: transaction }));
jest.mock('@/lib/uploaded-asset-service', () => ({ resolveUploadedAssetAbsolutePath: () => mockPath }));
jest.mock('@/lib/customer-scope', () => ({ customerAccessWhere: () => ({}) }));
jest.mock('@/lib/system-settings', () => ({ getNumericSystemSetting: async () => 2 }));
jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn() } }));
jest.mock('@/lib/signed-balance-transfer', () => ({}));
jest.mock('@/lib/user-hierarchy', () => ({ getHierarchyScope: () => ({ ownerVisibleIds: new Set(['owner']) }) }));
jest.mock('@/lib/audit', () => ({ recordAuditEventInTransaction: jest.fn() }));

const admin = { role: 'ADMIN', id: 'operator' } as CurrentUser;
let mockPath: string;
const asset = { id: 'asset', path: '/synthetic', status: 'ATTACHED', attachedId: 'customer' };
let entry: { id: string; status: string; deletedAt: Date; recoverableUntil: Date };
async function transaction(fn: (tx: unknown) => Promise<unknown>) {
  const status = asset.status;
  try { return await fn(mockTx); } catch (err) { asset.status = status; throw err; }
}
const unused = { count: () => 0 };
const mockTx = {
  $queryRaw: jest.fn(), customer: { findFirst: jest.fn().mockResolvedValue({ ownerId: 'owner' }) },
  receipt: unused, detail: unused, swift: unused, paymentAgentFile: unused, receiptGeneratorSession: unused,
  uploadedAsset: { findFirst: () => asset, count: jest.fn().mockReturnValue(0),
    update: () => { asset.status = 'DELETED'; },
    updateMany: () => { asset.status = 'ATTACHED'; return { count: 1 }; } },
  recoveryEntry: {
    create: jest.fn(({ data }) => (entry = { id: 'entry', status: 'RECOVERABLE', ...data })),
    findUnique: () => entry, findMany: () => [entry],
    update: ({ data }: { data: object }) => Object.assign(entry, data),
  },
};
it('retains the original bytes on archive failure, restores and retries a blocked purge', async () => {
  mockPath = join(await mkdtemp(join(tmpdir(), 'ledger-company-')), 'fixture.txt');
  await writeFile(mockPath, 'synthetic');
  mockTx.recoveryEntry.create.mockRejectedValueOnce(new Error('archive failed'));
  await expect(deleteCustomerCompanyFile(admin, 'asset')).rejects.toThrow('archive failed');
  expect(asset.status).toBe('ATTACHED');
  expect(await readFile(mockPath, 'utf8')).toBe('synthetic');
  await deleteCustomerCompanyFile(admin, 'asset');
  expect(entry.recoverableUntil.getTime() - entry.deletedAt.getTime()).toBe(2 * 86400000);
  mockTx.customer.findFirst.mockResolvedValueOnce(null);
  await expect(restoreRecoveryEntry(admin, 'entry')).rejects.toMatchObject({ status: 409 });
  await restoreRecoveryEntry(admin, 'entry');
  expect(asset.status).toBe('ATTACHED');
  expect(await restoreRecoveryEntry(admin, 'entry')).toMatchObject({ alreadyRestored: true });
  await deleteCustomerCompanyFile(admin, 'asset');
  mockTx.uploadedAsset.count.mockReturnValueOnce(1);
  expect(await purgeExpiredRecoveryEntries(entry.recoverableUntil)).toEqual({ purged: 0 });
  expect(await readFile(mockPath, 'utf8')).toBe('synthetic');
  expect(await purgeExpiredRecoveryEntries(entry.recoverableUntil)).toEqual({ purged: 1 });
  await expect(readFile(mockPath)).rejects.toMatchObject({ code: 'ENOENT' });
});
