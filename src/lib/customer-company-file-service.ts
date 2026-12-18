import { runInTransaction } from '@/lib/transaction';
import { archiveForRecovery } from '@/lib/recovery-service';
import {
  UploadedAssetAttachmentType,
  UploadedAssetCategory,
  UploadedAssetStatus,
  UserRole,
} from '@prisma/client';
import { apiErrorCodes, createApiError } from '@/lib/api-error';
import { customerAccessWhere } from '@/lib/customer-scope';
import { db } from '@/lib/db';
import type { CurrentUser } from '@/lib/request-auth';
import { stageUploadedAsset } from '@/lib/uploaded-asset-service';

export type CustomerCompanyFileSummary = {
  id: string;
  path: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
};

function ensureManager(currentUser: CurrentUser): void {
  if (currentUser.role !== UserRole.ADMIN && currentUser.role !== UserRole.SALES) {
    throw createApiError({ code: apiErrorCodes.FORBIDDEN, status: 403, message: '无权限' });
  }
}

async function getAccessibleCustomer(currentUser: CurrentUser, customerId: string, mode: 'read' | 'write' = 'read', client: Pick<typeof db, 'user' | 'customer'> = db) {
  ensureManager(currentUser);
  const id = String(customerId || '').trim();
  if (!id) {
    throw createApiError({ code: apiErrorCodes.BAD_REQUEST, status: 400, message: '缺少客户ID' });
  }

  const customer = await client.customer.findFirst({
    where: {
      ...await customerAccessWhere(currentUser, client, mode),
      id,
    },
    select: {
      id: true,
      companyName: true,
      companyAddress: true,
      city: true,
    },
  });
  if (!customer) {
    throw createApiError({ code: apiErrorCodes.RESOURCE_NOT_FOUND, status: 404, message: '客户不存在或无权限' });
  }
  return customer;
}

function toFileSummary(row: {
  id: string;
  path: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date;
}): CustomerCompanyFileSummary {
  return {
    id: row.id,
    path: row.path,
    name: row.name,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listCustomerCompanyFiles(currentUser: CurrentUser, customerId: string) {
  const customer = await getAccessibleCustomer(currentUser, customerId);
  const rows = await db.uploadedAsset.findMany({
    where: {
      category: UploadedAssetCategory.CUSTOMER_FILE,
      attachedType: UploadedAssetAttachmentType.CUSTOMER_FILE,
      attachedId: customer.id,
      status: UploadedAssetStatus.ATTACHED,
    },
    select: {
      id: true,
      path: true,
      name: true,
      mimeType: true,
      sizeBytes: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: 'desc' }],
  });

  return {
    data: rows.map(toFileSummary),
    message: `客户公司文件已加载，共 ${rows.length} 个`,
  };
}

export async function uploadAndAttachCustomerCompanyFile(input: {
  currentUser: CurrentUser;
  customerId: string;
  file: File;
  legacyResponse?: boolean;
}) {
  const customer = await getAccessibleCustomer(input.currentUser, input.customerId, 'write');
  const saved = await stageUploadedAsset({
    file: input.file,
    category: UploadedAssetCategory.CUSTOMER_FILE,
    createdBy: input.currentUser.id,
  });

  const attached = await runInTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Customer WHERE id = ${customer.id} FOR UPDATE`;
    await getAccessibleCustomer(input.currentUser, customer.id, 'write', tx);
    return tx.uploadedAsset.update({
      where: {
        path: saved.path,
        status: UploadedAssetStatus.STAGED,
      },
      data: {
        status: UploadedAssetStatus.ATTACHED,
        attachedType: UploadedAssetAttachmentType.CUSTOMER_FILE,
        attachedId: customer.id,
        expiresAt: null,
      },
    });
  });

  return {
    data: {
      file: toFileSummary(attached),
      ...(input.legacyResponse ? {
        ocrResult: { companyName: null, companyAddress: null, city: null },
        recognitionMessage: null,
        currentValues: {
          companyName: customer.companyName || '',
          companyAddress: customer.companyAddress || '',
          city: customer.city || '',
        },
      } : {}),
    },
    message: '客户公司文件已上传',
  };
}

export async function deleteCustomerCompanyFile(currentUser: CurrentUser, assetId: string) {
  ensureManager(currentUser);
  const id = String(assetId || '').trim();
  if (!id) {
    throw createApiError({ code: apiErrorCodes.BAD_REQUEST, status: 400, message: '缺少文件ID' });
  }

  return runInTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM UploadedAsset WHERE id = ${id} FOR UPDATE`;
    const asset = await tx.uploadedAsset.findFirst({ where: {
      id, category: 'CUSTOMER_FILE', attachedType: 'CUSTOMER_FILE', status: { in: ['ATTACHED', 'DELETED'] },
    } });
    if (!asset?.attachedId) throw createApiError({ code: apiErrorCodes.RESOURCE_NOT_FOUND, status: 404, message: '客户公司文件不存在' });
    const customerId = asset.attachedId;
    await tx.$queryRaw`SELECT id FROM Customer WHERE id = ${customerId} FOR UPDATE`;
    const customer = await tx.customer.findFirst({ where: { id: customerId, ...await customerAccessWhere(currentUser, tx, 'write') },
      select: { ownerId: true } });
    if (!customer) throw createApiError({ code: apiErrorCodes.RESOURCE_NOT_FOUND, status: 404, message: '客户不存在或无权限' });
    if (asset.status === 'ATTACHED') {
      const now = new Date();
      await tx.uploadedAsset.update({ where: { id, status: 'ATTACHED' }, data: { status: 'DELETED', deletedAt: now } });
      await archiveForRecovery(tx, { kind: 'CUSTOMER_FILE', resourceId: asset.id, ownerId: customer.ownerId,
        actorId: currentUser.id, snapshot: { customerId, path: asset.path }, files: [asset.path], now });
    }
    return { message: '客户公司文件已删除' };
  }, { isolationLevel: 'ReadCommitted' });
}
