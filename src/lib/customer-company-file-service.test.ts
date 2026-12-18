import { rm } from 'fs/promises';
import {
  UploadedAssetAttachmentType,
  UploadedAssetCategory,
  UploadedAssetStatus,
  UserRole,
} from '@prisma/client';
import { db } from '@/lib/db';
import {
  deleteCustomerCompanyFile,
  listCustomerCompanyFiles,
  uploadAndAttachCustomerCompanyFile,
} from '@/lib/customer-company-file-service';
import { stageUploadedAsset } from '@/lib/uploaded-asset-service';
import { archiveForRecovery } from '@/lib/recovery-service';
jest.mock('@/lib/recovery-service', () => ({ archiveForRecovery: jest.fn() }));
jest.mock('@/lib/transaction', () => ({ runInTransaction: (fn: (tx: unknown) => unknown) => fn(db) }));

jest.mock('fs/promises', () => ({ rm: jest.fn() }));
jest.mock('@/lib/uploaded-asset-service', () => ({
  stageUploadedAsset: jest.fn(),
  resolveUploadedAssetAbsolutePath: jest.fn((path: string) => `/abs${path}`),
}));
jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn() } }));
jest.mock('@/lib/db', () => ({
  db: {
    user: { findMany: async () => [
      { id: 'admin-1', role: 'ADMIN', level: 1, ledgerAccess: true },
      { id: 'sales-1', role: 'SALES', level: 3, parentId: 'admin-1', ledgerAccess: true },
    ] },
    $queryRaw: jest.fn(), customer: { findFirst: jest.fn() },
    uploadedAsset: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  },
}));

const adminUser = {
  id: 'admin-1',
  email: 'admin@example.com',
  name: 'Admin',
  role: UserRole.ADMIN,
  level: 1,
  parentId: null,
  createdById: null,
};

function makeFile(name = 'company.pdf', type = 'application/pdf') {
  return {
    name,
    type,
    size: 12,
    arrayBuffer: async () => Buffer.from('%PDF-test').buffer,
  } as File;
}

describe('customer-company-file-service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (db.customer.findFirst as jest.Mock).mockResolvedValue({
      id: 'customer-1',
      companyName: 'OLD CO',
      companyAddress: 'OLD ADDRESS',
      city: 'OLD CITY',
    });
    (stageUploadedAsset as jest.Mock).mockResolvedValue({
      path: '/upload/images/customers/files/company.pdf',
      name: 'company.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 12,
    });
    (db.uploadedAsset.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (db.uploadedAsset.findMany as jest.Mock).mockResolvedValue([]);
    const asset = {
      id: 'asset-1',
      path: '/upload/images/customers/files/company.pdf',
      name: 'company.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 12,
      createdAt: new Date('2026-06-30T00:00:00.000Z'),
      status: 'ATTACHED', attachedId: 'customer-1',
    };
    (db.uploadedAsset.findFirst as jest.Mock).mockResolvedValue(asset);
    (db.uploadedAsset.update as jest.Mock).mockResolvedValue(asset);
    (rm as jest.Mock).mockResolvedValue(undefined);
  });

  it.each([
    ['company.pdf', 'application/pdf'],
    ['company.png', 'image/png'],
    ['company.txt', 'text/plain'],
    ['company.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ])('attaches %s and returns the persisted summary without reading it for OCR', async (name, type) => {
    const file = makeFile(name, type);
    const readBytes = jest.spyOn(file, 'arrayBuffer');
    const result = await uploadAndAttachCustomerCompanyFile({ currentUser: adminUser, customerId: 'customer-1', file });

    expect(stageUploadedAsset).toHaveBeenCalledWith({
      file,
      category: UploadedAssetCategory.CUSTOMER_FILE,
      createdBy: 'admin-1',
    });
    expect(db.uploadedAsset.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { path: '/upload/images/customers/files/company.pdf', status: UploadedAssetStatus.STAGED },
      data: {
        status: UploadedAssetStatus.ATTACHED,
        attachedType: UploadedAssetAttachmentType.CUSTOMER_FILE,
        attachedId: 'customer-1',
        expiresAt: null,
      },
    }));
    expect(result.data.file).toMatchObject({ id: 'asset-1', createdAt: '2026-06-30T00:00:00.000Z' });
    expect(result.data).not.toHaveProperty('ocrResult');
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('leaves staged data for recovery rather than deleting bytes on an uncertain attach failure', async () => {
    const error = new Error('connection dropped');
    (db.uploadedAsset.update as jest.Mock).mockRejectedValueOnce(error);
    await expect(uploadAndAttachCustomerCompanyFile({
      currentUser: adminUser, customerId: 'customer-1', file: makeFile(),
    })).rejects.toBe(error);
    expect(rm).not.toHaveBeenCalled();
  });

  it('lists only attached company files for the accessible customer', async () => {
    (db.uploadedAsset.findMany as jest.Mock).mockResolvedValue([{ id: 'asset-1', path: '/upload/images/customers/files/a.pdf', name: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 100, createdAt: new Date('2026-06-30T00:00:00.000Z') }]);

    const result = await listCustomerCompanyFiles(adminUser, 'customer-1');

    expect(db.uploadedAsset.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        category: UploadedAssetCategory.CUSTOMER_FILE,
        attachedType: UploadedAssetAttachmentType.CUSTOMER_FILE,
        attachedId: 'customer-1',
        status: UploadedAssetStatus.ATTACHED,
      }),
    }));
    expect(result.data).toEqual([{ id: 'asset-1', path: '/upload/images/customers/files/a.pdf', name: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 100, createdAt: '2026-06-30T00:00:00.000Z' }]);
  });

  it('archives without unlinking and accepts repeated deletes', async () => {
    await deleteCustomerCompanyFile(adminUser, 'asset-1');
    (db.uploadedAsset.findFirst as jest.Mock).mockResolvedValueOnce({ status: 'DELETED', attachedId: 'customer-1' });
    await deleteCustomerCompanyFile(adminUser, 'asset-1');
    expect(archiveForRecovery).toHaveBeenCalledTimes(1);
    expect(rm).not.toHaveBeenCalled();
  });

  it('never unlinks bytes on database failure', async () => {
    (db.uploadedAsset.update as jest.Mock).mockRejectedValueOnce(new Error('db failed'));
    await expect(deleteCustomerCompanyFile(adminUser, 'asset-1')).rejects.toThrow('db failed');
    expect(archiveForRecovery).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
  });

  it('rejects company file operations when the customer is outside the user scope', async () => {
    (db.customer.findFirst as jest.Mock).mockResolvedValueOnce(null);

    await expect(listCustomerCompanyFiles(adminUser, 'customer-1')).rejects.toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
      status: 404,
    });
  });
});
