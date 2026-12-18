import { customerAccessWhere } from '@/lib/customer-scope';
import { NextRequest } from 'next/server';
import path from 'path';
import { UploadedAssetAttachmentType, UploadedAssetCategory, UploadedAssetStatus } from '@prisma/client';
import { apiErrorCodes } from '@/lib/api-error';
import { createApiErrorResponse, toApiErrorResponse } from '@/lib/api-error-response';
import { getCurrentUser } from '@/lib/request-auth';
import { db } from '@/lib/db';
import { buildDetailVisibilityWhere, buildReceiptVisibilityWhere, buildSwiftVisibilityWhere, getOwnerVisibleIds, managedOwnershipWhere } from '@/lib/resource-visibility';
import { parseActionRequest } from '@/lib/http-body';
import { enforceRateLimit } from '@/lib/rate-limit';
import { createApiError } from '@/lib/api-error';
import { saveUploadedImage, UploadValidationError } from '@/lib/upload';
import { createApiSuccessResponse } from '@/lib/api-success-response';
import { canReadReceiptHistoryImage, receiptHistoryTransferSelect } from '@/lib/receipt-history-payment';
import { stageUploadedAsset } from '@/lib/uploaded-asset-service';
import { logger } from '@/lib/logger';
import { privateFileResponse } from '@/lib/private-file-response';

const DEFAULT_UPLOAD_DIR = '/app/upload/images';
const PUBLIC_UPLOAD_PREFIX = '/upload/images/';
const UPLOAD_CATEGORIES: Record<string, UploadedAssetCategory> = {
  'receipt-direct': UploadedAssetCategory.RECEIPT_DIRECT,
  'agent-file': UploadedAssetCategory.AGENT_FILE,
};

function resolveImageMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.heic') return 'image/heic';
  if (ext === '.heif') return 'image/heif';
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.doc') return 'application/msword';
  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === '.xls') return 'application/vnd.ms-excel';
  if (ext === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (ext === '.txt') return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

export async function GET(request: NextRequest) {
  try {
    const currentUser = await getCurrentUser(request);
    if (!currentUser) {
      return createApiErrorResponse({ code: apiErrorCodes.AUTH_REQUIRED, status: 401, message: '未登录' }, request);
    }

    const { searchParams } = new URL(request.url);
    const rawPath = searchParams.get('path') || '';
    if (!rawPath.startsWith(PUBLIC_UPLOAD_PREFIX)) {
      return createApiErrorResponse({ code: apiErrorCodes.INVALID_FILE_PATH, status: 400, message: '无效图片路径' }, request);
    }

    const relativePath = rawPath.slice(PUBLIC_UPLOAD_PREFIX.length);
    if (!relativePath || relativePath.includes('..')) {
      return createApiErrorResponse({ code: apiErrorCodes.INVALID_FILE_PATH, status: 400, message: '无效图片路径' }, request);
    }

    const ownerIds = await getOwnerVisibleIds(currentUser);
    const [receipt, detail, swift, agentFile] = await Promise.all([
      db.receipt.findFirst({
        where: {
          imageUrl: rawPath,
          ...buildReceiptVisibilityWhere(ownerIds),
        },
        select: { id: true, generatedByBalanceTransfer: receiptHistoryTransferSelect.generatedByBalanceTransfer },
      }),
      db.detail.findFirst({
        where: {
          imageUrl: rawPath,
          ...buildDetailVisibilityWhere(ownerIds),
        },
        select: { id: true },
      }),
      db.swift.findFirst({
        where: {
          imageUrl: rawPath,
          ...buildSwiftVisibilityWhere(ownerIds),
        },
        select: { id: true },
      }),
      db.paymentAgentFile.findFirst({
        where: {
          path: rawPath,
          agent: {
            ...managedOwnershipWhere(ownerIds),
          },
        },
        select: { id: true },
      }),
    ]);
    const transfer = receipt?.generatedByBalanceTransfer;
    if (!canReadReceiptHistoryImage(transfer, ownerIds)) {
      return createApiErrorResponse({ code: apiErrorCodes.FILE_ACCESS_DENIED, status: 403, message: '无权访问该图片' }, request);
    }
    let customerFileAllowed = false;
    if (!receipt && !detail && !swift && !agentFile) {
      const customerFile = await db.uploadedAsset.findFirst({
        where: {
          path: rawPath,
          category: UploadedAssetCategory.CUSTOMER_FILE,
          attachedType: UploadedAssetAttachmentType.CUSTOMER_FILE,
          status: UploadedAssetStatus.ATTACHED,
          attachedId: { not: null },
        },
        select: { attachedId: true },
      });
      if (customerFile?.attachedId && currentUser.role !== 'USER') {
        const customer = await db.customer.findFirst({
          where: {
            id: customerFile.attachedId,
            ...await customerAccessWhere(currentUser),
          },
          select: { id: true },
        });
        customerFileAllowed = Boolean(customer);
      }
    }

    if (!receipt && !detail && !swift && !agentFile && !customerFileAllowed) {
      return createApiErrorResponse({ code: apiErrorCodes.FILE_ACCESS_DENIED, status: 403, message: '无权访问该图片' }, request);
    }

    const uploadDir = process.env.UPLOAD_DIR || DEFAULT_UPLOAD_DIR;
    const absolutePath = path.join(uploadDir, relativePath);
    const response = await privateFileResponse(request, absolutePath, { contentType: resolveImageMimeType(absolutePath), maxAgeSeconds: 3600 });
    if (customerFileAllowed || (transfer && transfer.state !== 'LEGACY')) response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch (error) {
    logger.error('Read upload image error', error);
    return toApiErrorResponse(error, {
      code: apiErrorCodes.FILE_READ_FAILED,
      status: 404,
      message: '图片读取失败',
    }, request);
  }
}

export const HEAD = GET;

export async function POST(request: NextRequest) {
  try {
    const currentUser = await getCurrentUser(request);
    if (!currentUser) {
      return createApiErrorResponse({ code: apiErrorCodes.AUTH_REQUIRED, status: 401, message: '未登录' }, request);
    }

    await enforceRateLimit('upload', request, { currentUser });
    const { action, data, file } = await parseActionRequest(request);
    if (action !== 'upload') {
      throw createApiError({
        code: apiErrorCodes.INVALID_ACTION,
        status: 400,
        message: '未知操作',
        detail: { action },
      });
    }
    if (!file) {
      throw createApiError({
        code: apiErrorCodes.BAD_REQUEST,
        status: 400,
        message: '请上传图片',
      });
    }

    const category = typeof data.category === 'string' ? data.category.trim() : '';
    const uploadedAssetCategory = category ? UPLOAD_CATEGORIES[category] : null;
    if (category && !uploadedAssetCategory) {
      throw createApiError({
        code: apiErrorCodes.BAD_REQUEST,
        status: 400,
        message: '上传分类无效',
        detail: { category },
      });
    }

    const saved = uploadedAssetCategory
      ? await stageUploadedAsset({
          file,
          category: uploadedAssetCategory,
          createdBy: currentUser.id,
        })
      : await saveUploadedImage(file);

    const payload = uploadedAssetCategory === UploadedAssetCategory.AGENT_FILE
      ? {
          path: saved.path,
          name: saved.name,
          mimeType: saved.mimeType,
          sizeBytes: saved.sizeBytes,
        }
      : saved;

    return createApiSuccessResponse({ data: payload }, request);
  } catch (error) {
    if (error instanceof Error && (error.message === 'aborted' || ('code' in error && (error as NodeJS.ErrnoException).code === 'ECONNRESET'))) {
      logger.error('Upload image aborted', {
        code: ('code' in error ? (error as NodeJS.ErrnoException).code : 'ABORTED') || 'ABORTED',
      });
      return createApiErrorResponse({
        code: apiErrorCodes.UPLOAD_ABORTED,
        status: 499,
        message: '上传中断，请在更稳定的网络下重试',
      }, request);
    }
    if (error instanceof UploadValidationError) {
      return toApiErrorResponse(error, {
        code: apiErrorCodes.BAD_REQUEST,
        status: 400,
        message: error.message,
      }, request);
    }
    logger.error('Upload image error', error);
    return toApiErrorResponse(error, {
      code: apiErrorCodes.INTERNAL_ERROR,
      status: 500,
      message: '图片上传失败',
    }, request);
  }
}
