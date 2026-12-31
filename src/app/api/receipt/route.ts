import { NextRequest, NextResponse } from 'next/server';
import { UploadedAssetCategory } from '@prisma/client';
import { ReceiptStatus } from '@prisma/client';
import { z } from 'zod';
import { db } from '@/lib/db';
import { recognizeReceipt } from '@/lib/ocr';
import { withAuth } from '@/lib/route-auth';
import { UploadValidationError } from '@/lib/upload';
import { assertSearchLength, InputValidationError, parseJsonWithSchema, receiptPayloadSchema } from '@/lib/validators';
import { parseActionRequest } from '@/lib/http-body';
import { toOcrDataUrl } from '@/lib/ocr-input';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { paymentTimeline, timelineSelect, type PaymentEvent } from '@/lib/settlement/history';
import { buildReceiptVisibilityWhere, buildOrderVisibilityWhere } from '@/lib/resource-visibility';
import { filterRowsBySearch } from '@/lib/text-search';
import { enforceRateLimit } from '@/lib/rate-limit';
import { createApiError } from '@/lib/api-error';
import { toApiErrorResponse } from '@/lib/api-error-response';
import { createApiSuccessResponse } from '@/lib/api-success-response';
import { buildReceiptBalanceAfterMap } from '@/lib/receipt-balance';
import { normalizeReceiptOcrResult } from '@/lib/receipt-normalization';
import { resolveUploadedAssetAbsolutePath, stageUploadedAsset } from '@/lib/uploaded-asset-service';
import {
  createReceiptRecord,
  markReceiptReceived,
  updateReceiptRecord,
} from '@/lib/receipt-service';
import { logger } from '@/lib/logger';
import type { ReceiptEditablePatch } from '@/lib/receipt-edit-types';
import {
  listReceiptEditRequests,
  requestReceiptEdit,
  reviewReceiptEdit,
} from '@/lib/receipt-edit-request-service';
import { reverseTransferReceipt } from '@/lib/balance-transfer-reversal-service';
import { effectiveReceiptAmount } from '@/lib/order-balance';
import { canReadReceiptHistoryImage, canReadTransferSource, receiptHistoryTransferSelect, voidedTransferReceiptWhere } from '@/lib/receipt-history-payment';
import { receiptImagePreviewResponse } from '@/lib/receipt-image-preview';
import { receiptBalanceSelect } from '@/lib/prepayments/balance-select';
import { returnHistory } from '@/lib/relocation/return-history';
import { detailReceiptTransferSelect, isBlockedForDetail } from '@/lib/signed-balance-transfer-guards';

const receiptEditablePatchSchema = z.object({
  receiptNo: z.string().nullable(),
  date: z.string().nullable(),
  orderNo: z.string().nullable(),
  invNo: z.string().nullable(),
  customerMark: z.string().nullable(),
  payer: z.string().nullable(),
  tel: z.string().nullable(),
});

function parseReceiptPayload(data: Record<string, unknown>) {
  if (typeof data.data === 'string') {
    return parseJsonWithSchema(data.data, receiptPayloadSchema, '收据数据格式错误');
  }
  const result = receiptPayloadSchema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new InputValidationError(issue?.message || '收据数据格式错误');
  }
  return result.data;
}

function parseReceiptEditablePatch(data: Record<string, unknown>): ReceiptEditablePatch {
  if (typeof data.data === 'string') {
    return parseJsonWithSchema(data.data, receiptEditablePatchSchema, '收据修改数据格式错误');
  }

  if (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
    const nestedResult = receiptEditablePatchSchema.safeParse(data.data);
    if (!nestedResult.success) {
      const issue = nestedResult.error.issues[0];
      throw new InputValidationError(issue?.message || '收据修改数据格式错误');
    }
    return nestedResult.data;
  }

  const result = receiptEditablePatchSchema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new InputValidationError(issue?.message || '收据修改数据格式错误');
  }
  return result.data;
}

const previewImage = withAuth(async (request, currentUser) => {
  const id = request.nextUrl.searchParams.get('receiptId')?.trim();
  try {
    if (!id || id.length > 191) throw createApiError({ code: 'BAD_REQUEST', status: 400, message: '缺少有效的收据 ID' });
    const { ownerVisibleIds } = await getHierarchyScope(currentUser);
    const owners = [...ownerVisibleIds];
    const receipt = await db.receipt.findFirst({
      where: { id, ...buildReceiptVisibilityWhere(owners) },
      select: { imageUrl: true, generatedByBalanceTransfer: receiptHistoryTransferSelect.generatedByBalanceTransfer },
    });
    if (!receipt?.imageUrl?.startsWith('/upload/images/')) {
      throw createApiError({ code: 'RESOURCE_NOT_FOUND', status: 404, message: '收据图片不存在' });
    }
    const transfer = receipt.generatedByBalanceTransfer;
    if (!canReadReceiptHistoryImage(transfer, owners)) {
      throw createApiError({ code: 'FILE_ACCESS_DENIED', status: 403, message: '无权访问该图片' });
    }
    return await receiptImagePreviewResponse(request, resolveUploadedAssetAbsolutePath(receipt.imageUrl),
      Boolean(transfer && transfer.state !== 'LEGACY'));
  } catch (error) {
    return toApiErrorResponse(error, { code: 'FILE_READ_FAILED', status: 500, message: '图片读取失败' }, request);
  }
});

const listReceipts = withAuth(async (request: NextRequest, currentUser) => {
  try {
    const { searchParams } = new URL(request.url);
    const requestedStatuses = searchParams.getAll('status').map((value) => value.trim()).filter(Boolean);
    const includeVoided = requestedStatuses.includes('VOIDED');
    const statuses = requestedStatuses.filter(status => status !== 'VOIDED') as ReceiptStatus[];
    if (statuses.some(status => !Object.values(ReceiptStatus).includes(status))) {
      throw createApiError({ code: 'BAD_REQUEST', status: 400, message: '无效的收据状态' });
    }
    const search = searchParams.get('search') || '';
    const orderId = searchParams.get('orderId');
    const dateFrom = searchParams.get('dateFrom');
    const dateTo = searchParams.get('dateTo');
    const amount = searchParams.get('amount') || searchParams.get('amountUsd');
    const minUsd = searchParams.get('minUsd');
    const maxUsd = searchParams.get('maxUsd');

    const scope = await getHierarchyScope(currentUser);
    const ownerIds = Array.from(scope.ownerVisibleIds);
    if (searchParams.get('statusSelection') === 'none') return NextResponse.json({ success: true, data: [] });
    const forDetail = searchParams.get('forDetail') === 'true';
    const filters: Record<string, unknown>[] = [
      buildReceiptVisibilityWhere(ownerIds),
    ];

    if (requestedStatuses.length > 0) {
      const activeStatuses = { status: { in: statuses }, NOT: voidedTransferReceiptWhere };
      filters.push(includeVoided
        ? { OR: [activeStatuses, voidedTransferReceiptWhere] }
        : activeStatuses);
    }
    if (forDetail) filters.push({ status: 'SR_Received' });
    if (search) assertSearchLength(search);
    if (orderId) filters.push({ orderId });
    if (dateFrom || dateTo) {
      filters.push({
        createdAt: {
          ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
          ...(dateTo ? { lte: new Date(`${dateTo}T23:59:59.999Z`) } : {}),
        },
      });
    }
    if (amount) {
      filters.push({ usd: Number(amount) });
    } else if (minUsd || maxUsd) {
      filters.push({
        usd: {
          ...(minUsd ? { gte: Number(minUsd) } : {}),
          ...(maxUsd ? { lte: Number(maxUsd) } : {}),
        },
      });
    }
    const where = filters.length === 1 ? filters[0] : { AND: filters };

    const receipts = await db.receipt.findMany({
      where,
      include: {
        attributedPayments:{where:{OR:[{closedAt:null,relocation:{pendingMode:{not:null},revokedAt:null}},
          {kind:'POOL_RETURN',closedAt:{not:null}}]},select:{id:true,kind:true}},
        customer: { select: { mark: true } },
        creator: { select: { id: true, name: true, email: true } },
        order: {
          include: {
            customer: { select: { mark: true } },
            invoice: { select: { id: true, invNo: true, canceledAt: true } },
          },
        },
        histories: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        detailItems: detailReceiptTransferSelect.detailItems,
        generatedByBalanceTransfer: { select: { id: true, ...detailReceiptTransferSelect.generatedByBalanceTransfer.select,
          sourceReceipt: { select: { receiptNo: true, orderNo: true, createdBy: true, managedById: true } } } },
        outgoingBalanceTransfers: { where: detailReceiptTransferSelect.outgoingBalanceTransfers.where, select: {
          ...detailReceiptTransferSelect.outgoingBalanceTransfers.select,
          generatedReceipt: { select: { receiptNo: true, createdBy: true, managedById: true } },
        } },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (forDetail) return NextResponse.json({ success: true, data: receipts.flatMap(receipt => {
      if (isBlockedForDetail(receipt)) return [];
      const amount = effectiveReceiptAmount({ ...receipt, attributedPayments:undefined,
        outgoingBalanceTransfers: receipt.outgoingBalanceTransfers.filter(edge => edge.state === 'COMPLETED') });
      return amount.gt(0) ? [{ id: receipt.id, orderNo: receipt.orderNo, customerMark: receipt.customer?.mark ?? receipt.customerMark,
        usd: amount.toNumber(), status: receipt.status, imageUrl: receipt.imageUrl, receiptNo: receipt.receiptNo }] : [];
    }) });

    const orderIds = Array.from(new Set(
      receipts
        .map((receipt) => receipt.orderId)
        .filter((value): value is string => typeof value === 'string' && value.length > 0),
    ));
    const timeline=new Map<string,PaymentEvent>();
    const balanceMap = new Map<string, number | null>();
    if (orderIds.length > 0) {
      const orders=await db.order.findMany({where:{id:{in:orderIds},...buildOrderVisibilityWhere(ownerIds)},select:timelineSelect});
      for(const order of orders) for(const [id,event] of paymentTimeline(order)) timeline.set(id,event);
      const orderAmounts = new Map<string, number>();
      for (const receipt of receipts) {
        if (!receipt.orderId || !receipt.order) continue;
        orderAmounts.set(receipt.orderId, Number(receipt.order.amount));
      }
      const orderReceipts = await db.receipt.findMany({
        where: {
          orderId: { in: orderIds },
          status: { not: ReceiptStatus.SIGNING_PENDING },
          ...buildReceiptVisibilityWhere(ownerIds),
        },
        select: {
          id: true,
          orderId: true,
          ...receiptBalanceSelect,
          attributedPayments: { where: { kind: 'BALANCE_AFTER' }, select: { amount: true }, take: 1 },
          createdAt: true,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      const computed = buildReceiptBalanceAfterMap(
        orderReceipts.map((row) => ({
          ...row,
          usd: effectiveReceiptAmount(row).toNumber(),
        })),
        orderAmounts,
      );
      for (const row of orderReceipts) {
        const snapshot = row.attributedPayments?.[0];
        balanceMap.set(row.id, snapshot ? Number(snapshot.amount) : computed.get(row.id) ?? null);
      }
    }

    const events = await returnHistory(receipts.flatMap(r=>(r.attributedPayments??[]).map(a=>a.id)),ownerIds);
    const enrichedReceipts = receipts.map((receipt) => {
      const { generatedByBalanceTransfer, outgoingBalanceTransfers, detailItems: _detailItems, attributedPayments: pending, ...row } = receipt;
      const completed = (outgoingBalanceTransfers || []).filter(item => item.state === 'COMPLETED');
      const reserved = (outgoingBalanceTransfers || []).filter(item => item.state === 'PENDING_SIGNATURE');
      const source = generatedByBalanceTransfer?.sourceReceipt;
      const reference = canReadTransferSource(source, ownerIds) ? (source?.receiptNo || source?.orderNo || null) : null;
      const visibleImage = canReadReceiptHistoryImage(generatedByBalanceTransfer, ownerIds);
      return {
        ...row,
        ...(pending?.some(a=>a.kind!=='POOL_RETURN')?{pendingRelocation:true}:{}),
        ...(pending?.some(a=>events.has(a.id))?{returnedDeposits:pending.flatMap(a=>events.get(a.id)??[])}:{}),
        invoiceCancelled: Boolean(row.order?.invoice?.canceledAt),
        imageUrl: visibleImage ? row.imageUrl : null,
        imageName: visibleImage ? row.imageName : null,
        customerMark: row.customer?.mark ?? row.customerMark,
        order: row.order ? { ...row.order,
          invoice: row.order.invoice?.canceledAt ? null : row.order.invoice,
          customerMark: row.order.customer?.mark ?? row.order.customerMark } : null,
        isSystemTransfer: Boolean(generatedByBalanceTransfer),
        transferReference: reference,
        signedTransferState: generatedByBalanceTransfer?.state && generatedByBalanceTransfer.state !== 'LEGACY' ? generatedByBalanceTransfer.state : null,
        inheritedDetail: Boolean(generatedByBalanceTransfer?.sourceDetailId),
        transferSummary: completed.length || reserved.length ? {
          transferred: completed.reduce((sum, item) => sum.plus(item.amount), row.usd.times(0)).toFixed(2),
          reserved: reserved.reduce((sum, item) => sum.plus(item.amount), row.usd.times(0)).toFixed(2),
          remaining: effectiveReceiptAmount({ ...row, outgoingBalanceTransfers: completed }).toFixed(2),
          targets: completed.flatMap(item => canReadTransferSource(item.generatedReceipt, ownerIds) && item.generatedReceipt?.receiptNo
            ? [{ receiptNo: item.generatedReceipt.receiptNo, amount: item.amount.toFixed(2) }] : []),
        } : null,
        balanceAfter: timeline.get(receipt.id)?.balanceAfter ?? balanceMap.get(receipt.id) ?? null,
        paymentType:timeline.get(receipt.id)?.type,
        roundingAdjustment:timeline.get(receipt.id)?.roundingAdjustment,
      };
    });

    return NextResponse.json({ success: true, data: filterRowsBySearch(enrichedReceipts, search) });
  } catch (error) {
    logger.error('Get receipts error', error);
    return toApiErrorResponse(error, {
      code: 'INTERNAL_ERROR',
      status: 500,
      message: '服务器错误',
    }, request);
  }
});

export async function GET(request: NextRequest) {
  if (new URL(request.url).searchParams.get('action') !== 'preview-image') return listReceipts(request);
  const response = await previewImage(request);
  if (response.status >= 400) {
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('Vary', 'Cookie');
  }
  return response;
}

export const HEAD = GET;

export const POST = withAuth(async (request: NextRequest, currentUser) => {
  try {
    const { action, data, file } = await parseActionRequest(request);
    const receiptId = typeof data.receiptId === 'string' ? data.receiptId : '';
    const expectedBalanceTransferId = typeof data.expectedBalanceTransferId === 'string'
      ? (data.expectedBalanceTransferId.trim() || null)
      : null;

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
        const ocrResult = normalizeReceiptOcrResult(await recognizeReceipt(base64) as unknown as Record<string, unknown>);
        logger.info('OCR receipt normalized fields', {
          receiptNo: ocrResult.receiptNo,
          orderNo: ocrResult.orderNo,
          invNo: ocrResult.invNo,
          usd: ocrResult.usd,
          isDeposit: ocrResult.isDeposit,
          hasPayer: Boolean(ocrResult.payer),
          hasTel: Boolean(ocrResult.tel),
        });
        const imagePath = await stageUploadedAsset({
          file,
          category: UploadedAssetCategory.RECEIPT_OCR,
          createdBy: currentUser.id,
        });

        return NextResponse.json({
          success: true,
          data: {
            ocrResult,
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
      const result = await createReceiptRecord({
        currentUser,
        payload: parseReceiptPayload(data),
        operationId: request.headers.get('Idempotency-Key'),
        imagePath: typeof data.imagePath === 'string' ? data.imagePath : null,
        imageName: typeof data.imageName === 'string' ? data.imageName : null,
        mode: action,
      });
      return createApiSuccessResponse({
        data: result.data,
        message: result.message,
      }, request);
    }

    if (action === 'request-edit') {
      if (!receiptId) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少收据ID',
        });
      }
      const result = await requestReceiptEdit({
        currentUser,
        receiptId,
        data: parseReceiptEditablePatch(data),
      });
      return createApiSuccessResponse({
        data: result.data,
        message: result.message,
      }, request);
    }

    if (action === 'review-edit') {
      const requestId = typeof data.requestId === 'string' ? data.requestId : '';
      const decision = data.decision === 'approve' || data.decision === 'reject'
        ? data.decision
        : null;
      if (!requestId) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少申请ID',
        });
      }
      if (!decision) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少审批动作',
        });
      }

      const result = await reviewReceiptEdit({
        currentUser,
        requestId,
        decision,
        comment: typeof data.comment === 'string' ? data.comment : null,
        expectedBalanceTransferId,
      });
      return createApiSuccessResponse({
        message: result.message,
      }, request);
    }

    if (action === 'list-edit-requests') {
      const rows = await listReceiptEditRequests(currentUser);
      return createApiSuccessResponse({
        data: rows,
      }, request);
    }

    if (action === 'update') {
      if (!receiptId) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少收据ID',
        });
      }
      if (!data.data) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少更新数据',
        });
      }

      const payload = parseReceiptEditablePatch(data);
      const result = await updateReceiptRecord({
        currentUser,
        receiptId,
        payload,
        imagePath: typeof data.imagePath === 'string' ? data.imagePath : null,
        imageName: typeof data.imageName === 'string' ? data.imageName : null,
        expectedBalanceTransferId,
      });
      return createApiSuccessResponse({
        data: result.data,
        message: '修改已完成',
      }, request);
    }

    if (action === 'reverse-transfer') {
      if (!receiptId) {
        throw createApiError({
          code: 'BAD_REQUEST',
          status: 400,
          message: '缺少收据ID',
        });
      }
      const result = await reverseTransferReceipt({ currentUser, receiptId });
      return createApiSuccessResponse({
        data: {
          alreadyReversed: result.alreadyReversed,
        },
        message: result.message,
      }, request);
    }

    if (action === 'mark-received') {
      const result = await markReceiptReceived({ currentUser, receiptId });
      return NextResponse.json({ success: true, data: result.data });
    }

    throw createApiError({
      code: 'INVALID_ACTION',
      status: 400,
      message: '未知操作',
      detail: { action },
    });
  } catch (error) {
    logger.error('Receipt API error', error);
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
