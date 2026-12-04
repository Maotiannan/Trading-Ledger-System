import { NextRequest, NextResponse } from 'next/server';
import { readFile } from 'node:fs/promises';
import { DetailStatus, ReceiptStatus } from '@prisma/client';
import { UploadedAssetCategory } from '@prisma/client';
import { db } from '@/lib/db';
import { recognizeDetail } from '@/lib/ocr';
import { findMatchingReceipt } from '@/lib/matching';
import { withAuth } from '@/lib/route-auth';
import { UploadValidationError } from '@/lib/upload';
import { assertSearchLength, detailPayloadSchema, InputValidationError, parseJsonWithSchema } from '@/lib/validators';
import { parseActionRequest } from '@/lib/http-body';
import { toOcrDataUrl } from '@/lib/ocr-input';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { buildDetailVisibilityWhere } from '@/lib/resource-visibility';
import { filterRowsBySearch } from '@/lib/text-search';
import { createApiError } from '@/lib/api-error';
import { toApiErrorResponse } from '@/lib/api-error-response';
import { createApiSuccessResponse } from '@/lib/api-success-response';
import { enforceRateLimit } from '@/lib/rate-limit';
import { ensureDetailPreviewImage, regenerateDetailPreviewImage } from '@/lib/detail-image-assets';
import { stageUploadedAsset } from '@/lib/uploaded-asset-service';
import { resolveUploadedAssetAbsolutePath } from '@/lib/uploaded-asset-service';
import { createDetailRecord, updateDetailRecord } from '@/lib/detail-service';
import { listDetailEditRequests, requestDetailEdit, reviewDetailEdit } from '@/lib/detail-edit-request-service';
import type { DetailEditablePatch } from '@/lib/detail-edit-types';
import { lookupInvoiceOrderContext } from '@/lib/invoice-read-service';
import { logger } from '@/lib/logger';
import { calculateSwiftTransferSummary } from '@/lib/swift-transfer-summary';
import { getSwiftFeePerCopy } from '@/lib/swift-transfer-service';
import { privateFileResponse } from '@/lib/private-file-response';

function parseDetailPayloadValue(value: unknown) {
  if (typeof value === 'string') {
    return parseJsonWithSchema(value, detailPayloadSchema, '明细数据格式错误');
  }
  const result = detailPayloadSchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new InputValidationError(issue?.message || '明细数据格式错误');
  }
  return result.data;
}

function parseDetailPayload(data: Record<string, unknown>) {
  return parseDetailPayloadValue(data);
}

function parseDetailCreatePayload(data: Record<string, unknown>) {
  return parseDetailPayloadValue(data.data ?? data);
}

function parseDetailEditablePatch(value: unknown): DetailEditablePatch {
  const payload = parseDetailPayloadValue(value);
  return {
    date: payload.date,
    agentId: payload.agentId ?? null,
    items: payload.items.map((item) => ({
      mark: item.mark,
      orderNo: item.orderNo,
      amount: item.amount,
      receiptId: item.receiptId ?? item.matchedReceiptId ?? null,
    })),
  };
}

function parseDetailStatuses(searchParams: URLSearchParams): DetailStatus[] {
  return searchParams
    .getAll('status')
    .filter((status): status is DetailStatus => Object.values(DetailStatus).includes(status as DetailStatus));
}

export const GET = withAuth(async (request: NextRequest, currentUser) => {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') || '';
    const statuses = parseDetailStatuses(searchParams);
    const search = searchParams.get('search') || '';
    const dateFrom = searchParams.get('dateFrom');
    const dateTo = searchParams.get('dateTo');
    const amount = searchParams.get('amount');
    const minAmount = searchParams.get('minAmount');
    const maxAmount = searchParams.get('maxAmount');

    if (action === 'waiting-options') {
      const scope = await getHierarchyScope(currentUser);
      const ownerIds = Array.from(scope.ownerVisibleIds);
      const rows = await db.detail.findMany({
        where: {
          status: { in: [DetailStatus.Waiting_SWIFT, DetailStatus.Bank_Transfer] },
          ...buildDetailVisibilityWhere(ownerIds),
        },
        select: {
          id: true,
          date: true,
          totalAmount: true,
          swifts: { select: { amount: true, status: true, hasError: true } },
        },
        orderBy: [
          { date: 'desc' },
          { createdAt: 'desc' },
        ],
      });
      const maxFeePerCopy = await getSwiftFeePerCopy();
      const options = rows.map(({ swifts, ...detail }) => ({
        ...detail,
        transferSummary: calculateSwiftTransferSummary(detail.totalAmount, swifts, maxFeePerCopy),
      })).filter((detail) => detail.transferSummary.remainingAmount > 0);
      return NextResponse.json({ success: true, data: options });
    }

    if (action === 'order-preview') {
      const orderNo = (searchParams.get('orderNo') || '').trim();
      const amountRaw = searchParams.get('amount') || '';
      const amount = Number(amountRaw);
      if (!orderNo) {
        return NextResponse.json({
          success: true,
          data: {
            matchedReceiptId: null,
            linkedReceiptLabel: null,
            suggestedMark: null,
            willCreateReceipt: false,
          },
        });
      }

      const ownerIds = [...(await getHierarchyScope(currentUser)).ownerVisibleIds];
      const matchedReceiptId = Number.isFinite(amount) && amount > 0
        ? await findMatchingReceipt(orderNo, amount, ownerIds, {
            statuses: [ReceiptStatus.SR_Received, ReceiptStatus.Waiting_SWIFT, ReceiptStatus.Bank_Transfer],
            requireAmountTolerance: false,
          })
        : null;
      const matchedReceipt = matchedReceiptId
        ? await db.receipt.findUnique({
            where: { id: matchedReceiptId },
            select: { id: true, orderNo: true },
          })
        : null;
      const context = await lookupInvoiceOrderContext(currentUser, orderNo);
      const exactMatches = Array.isArray(context.data?.exactMatches) ? context.data.exactMatches : [];
      const latestExactMatch = exactMatches.length > 0 && exactMatches[0] && typeof exactMatches[0] === 'object'
        ? exactMatches[0] as Record<string, unknown>
        : null;
      const inferredCustomer = context.data?.inferredCustomer && typeof context.data.inferredCustomer === 'object'
        ? context.data.inferredCustomer as Record<string, unknown>
        : null;
      const suggestedMark = String(
        latestExactMatch?.customerMark
        || inferredCustomer?.mark
        || ''
      ).trim() || null;

      return NextResponse.json({
        success: true,
        data: {
          matchedReceiptId,
          linkedReceiptLabel: matchedReceipt?.orderNo?.trim() || null,
          suggestedMark,
          willCreateReceipt: !matchedReceiptId,
        },
      });
    }

    if (action === 'preview-image') {
      const detailId = searchParams.get('detailId') || '';
      if (!detailId) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少明细ID',
        });
      }

      const scope = await getHierarchyScope(currentUser);
      const visibleDetail = await db.detail.findFirst({
        where: {
          id: detailId,
          ...buildDetailVisibilityWhere(Array.from(scope.ownerVisibleIds)),
        },
        select: { id: true },
      });
      if (!visibleDetail) {
        throw createApiError({
          code: 'RESOURCE_NOT_FOUND',
          status: 404,
          message: '付款明细不存在或无权访问',
          detail: { detailId },
        });
      }

      const previewImage = await ensureDetailPreviewImage(visibleDetail.id);
      return await privateFileResponse(request, resolveUploadedAssetAbsolutePath(previewImage.path), {
        contentType: previewImage.mimeType,
        disposition: `inline; filename="${encodeURIComponent(previewImage.name)}"`,
      });
    }

    if (action === 'export-pic') {
      const detailId = searchParams.get('detailId') || '';
      if (!detailId) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少明细ID',
        });
      }

      const scope = await getHierarchyScope(currentUser);
      const detail = await db.detail.findFirst({
        where: {
          id: detailId,
          ...buildDetailVisibilityWhere(Array.from(scope.ownerVisibleIds)),
        },
        select: { id: true },
      });

      if (!detail) {
        throw createApiError({
          code: 'RESOURCE_NOT_FOUND',
          status: 404,
          message: '付款明细不存在或无权访问',
          detail: { detailId },
        });
      }
      const exportImage = await regenerateDetailPreviewImage(detail.id, { includeBuffer: true });
      const buffer = exportImage.buffer ?? await readFile(resolveUploadedAssetAbsolutePath(exportImage.path));
      return new NextResponse(new Uint8Array(buffer), {
        status: 200,
        headers: {
          'Content-Type': exportImage.mimeType,
          'Content-Disposition': `attachment; filename=\"${encodeURIComponent(exportImage.name)}\"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    if (searchParams.get('statusSelection') === 'none') return NextResponse.json({ success: true, data: [] });
    const scope = await getHierarchyScope(currentUser);
    const ownerIds = Array.from(scope.ownerVisibleIds);
    const filters: Record<string, unknown>[] = [
      buildDetailVisibilityWhere(ownerIds),
    ];

    if (statuses.length === 1) filters.push({ status: statuses[0] });
    if (statuses.length > 1) filters.push({ status: { in: statuses } });
    if (search) assertSearchLength(search);
    if (dateFrom || dateTo) {
      filters.push({
        createdAt: {
          ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
          ...(dateTo ? { lte: new Date(`${dateTo}T23:59:59.999Z`) } : {}),
        },
      });
    }
    if (amount) {
      filters.push({ totalAmount: Number(amount) });
    } else if (minAmount || maxAmount) {
      filters.push({
        totalAmount: {
          ...(minAmount ? { gte: Number(minAmount) } : {}),
          ...(maxAmount ? { lte: Number(maxAmount) } : {}),
        },
      });
    }
    const where = filters.length === 1 ? filters[0] : { AND: filters };

    const details = await db.detail.findMany({
      where,
      include: {
        agent: true,
        creator: { select: { id: true, name: true, email: true } },
        items: {
          include: {
            receipt: { include: { customer: { select: { mark: true } }, order: { select: { customer: { select: { mark: true } } } } } },
          },
        },
        swifts: { select: { amount: true, status: true, hasError: true } },
        histories: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const maxFeePerCopy = await getSwiftFeePerCopy();
    const rows = details.map(({ swifts, ...detail }) => ({
      ...detail,
      items: detail.items.map(item => ({ ...item, mark: item.receipt?.customer?.mark ?? item.receipt?.order?.customer?.mark ?? item.mark })),
      transferSummary: calculateSwiftTransferSummary(detail.totalAmount, swifts, maxFeePerCopy),
    }));
    return NextResponse.json({ success: true, data: filterRowsBySearch(rows, search) });
  } catch (error) {
    logger.error('Get details error', error);
    return toApiErrorResponse(error, {
      code: 'INTERNAL_ERROR',
      status: 500,
      message: '服务器错误',
    }, request);
  }
});

export const POST = withAuth(async (request: NextRequest, currentUser) => {
  try {
    const { action, data: requestData, file } = await parseActionRequest(request);
    const detailId = typeof requestData.detailId === 'string' ? requestData.detailId : '';

    if (action === 'recognize') {
      await enforceRateLimit('upload', request, { currentUser });
      if (!file) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '请上传图片',
        });
      }

      try {
        const base64 = await toOcrDataUrl(file);
        const ocrResult = await recognizeDetail(base64);

        const ownerIds = [...(await getHierarchyScope(currentUser)).ownerVisibleIds];
        const matchedItems: Array<(typeof ocrResult.items)[number] & { matchedReceiptId: string | null }> = [];
        for (const item of ocrResult.items) {
          const matchedReceiptId = await findMatchingReceipt(item.orderNo, item.amount, ownerIds);
          matchedItems.push({ ...item, matchedReceiptId });
        }

        const imagePath = await stageUploadedAsset({
          file,
          category: UploadedAssetCategory.DETAIL_OCR,
          createdBy: currentUser.id,
        });

        return NextResponse.json({
          success: true,
          data: {
            ocrResult: { ...ocrResult, items: matchedItems },
            image: imagePath,
          },
        });
      } catch (error) {
        if (error instanceof UploadValidationError) {
          throw createApiError({
            code: 'BAD_REQUEST',
            status: 400,
            message: error.message,
          });
        }
        const detail = error instanceof Error ? error.message : '未知错误';
        throw createApiError({
          code: 'INTERNAL_ERROR',
          status: 500,
          message: `AI识别失败：${detail}`,
        });
      }
    }

    if (action === 'confirm' || action === 'direct-create') {
      const result = await createDetailRecord({
        currentUser,
        payload: parseDetailCreatePayload(requestData),
        imagePath: typeof requestData.imagePath === 'string' ? requestData.imagePath : null,
        imageName: typeof requestData.imageName === 'string' ? requestData.imageName : null,
        mode: action,
      });
      return createApiSuccessResponse({
        data: result.data,
        message: result.message,
      }, request);
    }

    if (action === 'update') {
      if (currentUser.role !== 'ADMIN') {
        throw createApiError({
          code: 'FORBIDDEN',
          status: 403,
          message: '只有管理员可以直接修改付款明细',
          detail: { role: currentUser.role },
        });
      }
      if (!detailId) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少明细ID',
        });
      }
      if (!requestData.data) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少更新数据',
        });
      }

      const payload = parseDetailPayloadValue(requestData.data);
      const result = await updateDetailRecord({
        currentUser,
        detailId,
        payload,
        imagePath: typeof requestData.imagePath === 'string' ? requestData.imagePath : null,
        imageName: typeof requestData.imageName === 'string' ? requestData.imageName : null,
      });
      return NextResponse.json({ success: true, data: result.data });
    }

    if (action === 'request-edit') {
      const result = await requestDetailEdit({
        currentUser,
        detailId,
        data: parseDetailEditablePatch(requestData.data),
      });
      return createApiSuccessResponse({
        data: result.data,
        message: result.message,
      }, request);
    }

    if (action === 'review-edit') {
      const requestId = typeof requestData.requestId === 'string' ? requestData.requestId : '';
      const decision = requestData.decision === 'approve' || requestData.decision === 'reject'
        ? requestData.decision
        : null;
      if (!requestId || !decision) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少审批参数',
          detail: { requestId, decision: requestData.decision },
        });
      }

      const result = await reviewDetailEdit({
        currentUser,
        requestId,
        decision,
        comment: typeof requestData.comment === 'string' ? requestData.comment : null,
      });
      return createApiSuccessResponse({ message: result.message }, request);
    }

    if (action === 'list-edit-requests') {
      const rows = await listDetailEditRequests(currentUser);
      return NextResponse.json({ success: true, data: rows });
    }

    throw createApiError({
      code: 'INVALID_ACTION',
      status: 400,
      message: '未知操作',
      detail: { action },
    });
  } catch (error) {
    logger.error('Detail API error', error);
    if (error instanceof UploadValidationError || error instanceof InputValidationError) {
      return toApiErrorResponse(error, {
        code: 'BAD_REQUEST',
        status: 400,
        message: error.message,
      }, request);
    }
    return toApiErrorResponse(error, {
      code: 'INTERNAL_ERROR',
      status: 500,
      message: '服务器错误',
    }, request);
  }
});
