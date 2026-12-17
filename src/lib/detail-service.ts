import { findOrderIdByNoOrAlias } from '@/lib/order-alias-db';
import { orderMatchingWhere } from '@/lib/ledger-matching-scope';
import {bindBuyer} from './relocation/collection';
import { canEditPaymentDetailStatus } from '@/lib/ledger-action-policy';
import { DetailSourceMode, DetailStatus, ReceiptStatus, UploadedAssetAttachmentType } from '@prisma/client';
import { db } from '@/lib/db';
import { canAccessOwnedResourceAsync } from '@/lib/ownership';
import { recordAuditEvent } from '@/lib/audit';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { createApiError, isApiError } from '@/lib/api-error';
import { runFinancialTransaction as runInTransaction, type DbTransactionClient } from '@/lib/transaction';
import { findMatchingReceipt, findOrCreateOrder, updateOrderBalance, type FindMatchingReceiptOptions } from '@/lib/matching';
import { resolveCustomer } from '@/lib/customer-matching';
import type { CurrentUser } from '@/lib/request-auth';
import type { DetailPayload } from '@/lib/validators';
import { attachUploadedAssetByPath } from '@/lib/uploaded-asset-service';
import { resolveAccessiblePaymentAgentId } from '@/lib/payment-agent-service';
import { ensureDetailPreviewImage } from '@/lib/detail-image-assets';
import { logger } from '@/lib/logger';
import { projectPaymentReceiptInTransaction } from '@/lib/email/email-notification-projector';
import { getSwiftFeePerCopy, lockSwiftDetail, syncSwiftTransferState } from '@/lib/swift-transfer-service';
import { calculateSwiftTransferSummary } from '@/lib/swift-transfer-summary';
import { addMoney } from '@/lib/money';
import { lockReceiptBalances } from '@/lib/order-balance-lock';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { lockMatchingCustomer, lockMatchingOrder } from '@/lib/ledger-matching-scope';
import { detailReceiptTransferSelect, isBlockedForDetail, protectTransferDetail } from '@/lib/signed-balance-transfer-guards';
import { effectiveReceiptAmount } from '@/lib/order-balance';
import { sourceReceiptCustomer } from '@/lib/integrations/mucont-invoice-customer';

type DetailProcessedItem = {
  mark: string | null;
  orderNo: string | null;
  amount: number;
  receiptId: string | null;
};

function badRequest(message: string, detail?: unknown) {
  return createApiError({ code: 'BAD_REQUEST', status: 400, message, detail });
}

function forbidden(message: string, detail?: unknown) {
  return createApiError({ code: 'FORBIDDEN', status: 403, message, detail });
}

async function resolveDetailItemCustomer(mark: string | null, ownerIds: string[], tx: DbTransactionClient) {
  const normalized = typeof mark === 'string' ? mark.trim() : '';
  if (!normalized) {
    return {
      customerId: null,
      customerMark: null,
      customerName: null,
      customerPhone: null,
      customerCity: null,
      needsCustomerFix: true,
    };
  }
  const matched = await resolveCustomer({ customerMark: normalized, ownerIds }, tx);
  return {
    customerId: matched.customerId,
    customerMark: matched.customerMark,
    customerName: matched.customerName,
    customerPhone: matched.customerPhone,
    customerCity: matched.customerCity,
    needsCustomerFix: matched.needsCustomerFix,
  };
}

async function getAccessibleReceipt(
  receiptId: string,
  ownerIds: string[],
  client: DbTransactionClient,
  editingDetailId?: string,
) {
  const receipt = await client.receipt.findUnique({
    where: { id: receiptId },
    select: { customerMark:true,id: true, usd: true, createdBy: true, managedById: true, customerId: true, orderId: true, imageUrl: true, imageName: true, status: true, ...detailReceiptTransferSelect },
  });
  if (!receipt) {
    throw createApiError({
      code: 'RESOURCE_NOT_FOUND',
      status: 400,
      message: '关联收据不存在',
      detail: { receiptId },
    });
  }
  if (!ownerIds.includes(receipt.managedById || receipt.createdBy)) {
    throw forbidden('关联记录不在当前管理范围，请刷新后重试');
  }
  if (receipt.orderId) await lockMatchingOrder(client, ownerIds, receipt.orderId);
  await lockMatchingCustomer(client, ownerIds, receipt.customerId);
  if (receipt.status === ReceiptStatus.SIGNING_PENDING) {
    throw badRequest('签名未完成的收据不能进入付款明细流程', { receiptId, status: receipt.status });
  }
  if (isBlockedForDetail(receipt, editingDetailId)) {
    throw badRequest('该收据有余额转移、已随原明细汇出或已作废，不能再次归集', { receiptId });
  }
  return receipt;
}

async function maybeAttachReceiptImage(
  client: DbTransactionClient | typeof db,
  receiptId: string,
  current: { imageUrl: string | null; imageName: string | null },
  imagePath: string | null,
  imageName: string | null
): Promise<void> {
  if (!imagePath || current.imageUrl) return;
  await client.receipt.update({
    where: { id: receiptId },
    data: {
      imageUrl: imagePath,
      imageName: imageName || current.imageName,
    },
  });
}

async function processDetailItems(params: {
  items: Array<{
    mark: string | null;
    orderNo: string | null;
    amount: number;
    receiptId: string | null;
    suggested?: boolean;
  }>;
  currentUser: CurrentUser;
  imagePath: string | null;
  imageName: string | null;
  autoCreateNote: string;
  receiptMatchOptions?: FindMatchingReceiptOptions;
  requiredExplicitReceiptStatus?: ReceiptStatus;
  editingDetailId?: string;
  tx: DbTransactionClient;
}): Promise<{ items: DetailProcessedItem[]; touchedOrderIds: string[]; createdReceiptIds: string[] }> {
  const ownerIds = [...(await getHierarchyScope(params.currentUser, params.tx)).ownerVisibleIds];
  const processedItems: DetailProcessedItem[] = [];
  const touchedOrderIds = new Set<string>();
  const usedReceiptIds = new Set<string>();
  const createdReceiptIds: string[] = [];

  for (const item of params.items) {
    let receiptId = item.receiptId;

    let requiredEffectiveAmount: number | null = null;
    const verify = async (id: string) => {
      await lockReceiptBalances(params.tx, [id]);
      const receipt = await getAccessibleReceipt(id, ownerIds, params.tx, params.editingDetailId);
      if (receipt.orderId && await params.tx.orderRelocation?.count({where:{orderId:receipt.orderId}})) {
        const fail = () => badRequest('请核对转移订单与收据后手选 / Verify buyer and select the exact receipt');
        if (!item.orderNo || !receipt.customerId || receipt.customerMark !== item.mark ||
            !addMoney([receipt.usd]).eq(item.amount) ||
            await findOrderIdByNoOrAlias(item.orderNo, orderMatchingWhere(ownerIds), params.tx) !== receipt.orderId)
          throw fail();
        if (!item.receiptId || item.suggested) {
          if (item.suggested && await findMatchingReceipt(item.orderNo, item.amount, ownerIds,
            { ...params.receiptMatchOptions, rejectAmbiguousRelocation:true }, params.tx) !== id) throw fail();
          const order = await params.tx.order.findUniqueOrThrow({where:{id:receipt.orderId},
            select:{customerId:true,relocations:{select:{customerId:true}}}});
          const matches = await params.tx.customer.findMany({where:{
            id:{in:[order.customerId || '', ...order.relocations.map(r=>r.customerId)]},mark:item.mark || '',
          },select:{id:true}});
          if (matches.length !== 1 || matches[0].id !== receipt.customerId) throw fail();
        }
      }
      const completed = (receipt.outgoingBalanceTransfers || []).filter(edge => edge.state === 'COMPLETED');
      if (completed.length || receipt.generatedByBalanceTransfer?.sourceReceiptId) {
        requiredEffectiveAmount = effectiveReceiptAmount({ ...receipt, outgoingBalanceTransfers: completed }).toNumber();
      }
      return receipt;
    };
    if (receiptId) {
      if (usedReceiptIds.has(receiptId)) {
        throw badRequest('同一张收据不能重复加入付款明细', { receiptId });
      }
      try {
        const receipt = await verify(receiptId);
        if (params.requiredExplicitReceiptStatus && receipt.status !== params.requiredExplicitReceiptStatus) {
          throw badRequest('只有SR_Received状态的收据可以加入新建付款明细', {
            receiptId,
            status: receipt.status,
          });
        }
        await maybeAttachReceiptImage(params.tx, receiptId, receipt, params.imagePath, params.imageName);
      } catch (error) {
        if (isApiError(error) && error.code === 'RESOURCE_NOT_FOUND' && item.orderNo) {
          receiptId = null;
        } else {
          throw error;
        }
      }
    }

    if (!receiptId && item.orderNo) {
      const autoMatchedReceiptId = await findMatchingReceipt(item.orderNo, item.amount, ownerIds, {...params.receiptMatchOptions, rejectAmbiguousRelocation:true}, params.tx);
      if (autoMatchedReceiptId) {
        if (usedReceiptIds.has(autoMatchedReceiptId)) {
          throw badRequest('同一张收据不能重复加入付款明细，请删除重复手动行', { receiptId: autoMatchedReceiptId });
        }
        const matchedReceipt = await verify(autoMatchedReceiptId);
        receiptId = autoMatchedReceiptId;
        await maybeAttachReceiptImage(params.tx, receiptId, matchedReceipt, params.imagePath, params.imageName);
      }
    }

    if (!receiptId && item.orderNo) {
      const orderId = await findOrCreateOrder(item.orderNo, params.currentUser.id, ownerIds, params.tx);
      await lockMatchingOrder(params.tx, ownerIds, orderId);
      const buyer=await bindBuyer(params.tx,params.currentUser,orderId,null,item.mark);
      const sourceCustomer = buyer || await sourceReceiptCustomer(params.tx, orderId);
      const customerInfo = sourceCustomer || await resolveDetailItemCustomer(item.mark, ownerIds, params.tx);
      if(!buyer)await lockMatchingCustomer(params.tx, ownerIds, customerInfo.customerId);
      const newReceipt = await params.tx.receipt.create({
        data: {
          orderNo: item.orderNo,
          usd: item.amount,
          status: ReceiptStatus.SR_Received,
          orderId,
          createdBy: params.currentUser.id,
          note: params.autoCreateNote,
          imageUrl: params.imagePath,
          imageName: params.imageName,
          customerId: customerInfo.customerId,
          customerMark: customerInfo.customerMark,
          customerName: customerInfo.customerName,
          customerPhone: customerInfo.customerPhone,
          customerCity: customerInfo.customerCity,
          needsCustomerFix: customerInfo.needsCustomerFix,
        },
      });
      receiptId = newReceipt.id;
      createdReceiptIds.push(newReceipt.id);
      touchedOrderIds.add(orderId);

      if (!sourceCustomer) await params.tx.order.update({
        where: { id: orderId },
        data: {
          customerId: customerInfo.customerId,
          customerMark: customerInfo.customerMark,
          customerName: customerInfo.customerName,
          customerPhone: customerInfo.customerPhone,
          customerCity: customerInfo.customerCity,
          needsCustomerFix: customerInfo.needsCustomerFix,
        },
      });
    }

    if (requiredEffectiveAmount !== null && !addMoney([item.amount]).equals(requiredEffectiveAmount)) {
      throw badRequest('付款明细金额必须等于原收据剩余有效金额，请刷新后重选收据', { receiptId, amount: requiredEffectiveAmount });
    }
    processedItems.push({
      mark: item.mark,
      orderNo: item.orderNo,
      amount: item.amount,
      receiptId,
    });
    if (receiptId) {
      usedReceiptIds.add(receiptId);
    }
  }

  return {
    items: processedItems,
    touchedOrderIds: Array.from(touchedOrderIds),
    createdReceiptIds,
  };
}

function normalizeItems(payload: DetailPayload, ocr = false) {
  return payload.items.map((item) => ({
    mark: item.mark,
    orderNo: item.orderNo,
    amount: item.amount,
    receiptId: item.receiptId || item.matchedReceiptId || null,
    suggested: ocr || !!item.matchedReceiptId,
  }));
}

async function setReceiptsWaitingSwift(tx: DbTransactionClient, receiptIds: string[]) {
  await setReceiptsStatus(tx, receiptIds, ReceiptStatus.Waiting_SWIFT);
}

async function setReceiptsStatus(tx: DbTransactionClient, receiptIds: string[], status: ReceiptStatus) {
  if (receiptIds.length === 0) return;
  await tx.receipt.updateMany({
    where: { id: { in: receiptIds }, status: { notIn: ['SIGNING_PENDING', 'TRANSFERRED'] } },
    data: { status },
  });
}

function getReceiptStatusAfterDetailUpdate(detailStatus: DetailStatus): ReceiptStatus {
  return detailStatus === DetailStatus.Bank_Transfer
    ? ReceiptStatus.Bank_Transfer
    : ReceiptStatus.Waiting_SWIFT;
}

async function applyDetailUpdate(params: {
  tx: DbTransactionClient | typeof db;
  currentUser: CurrentUser;
  detailId: string;
  payload: DetailPayload;
  imagePath?: string | null;
  imageName?: string | null;
  historyNote: string;
}) {
  const { tx, currentUser, detailId, payload, imagePath, imageName, historyNote } = params;

  await lockSwiftDetail(tx, detailId);
  await protectTransferDetail(tx, detailId);

  const existingDetail = await tx.detail.findUnique({
    where: { id: detailId },
    include: { items: true, swifts: true },
  });
  if (!existingDetail) {
    throw createApiError({
      code: 'RESOURCE_NOT_FOUND',
      status: 400,
      message: '明细不存在',
      detail: { detailId },
    });
  }
  if (!(await canAccessOwnedResourceAsync(existingDetail.managedById || existingDetail.createdBy, currentUser))) {
    throw forbidden('无权修改该明细', {
      detailId,
      createdBy: existingDetail.createdBy,
    });
  }
  if (!canEditPaymentDetailStatus(existingDetail.status)) {
    throw badRequest('RECEIVED状态下禁止修改', { detailId, status: existingDetail.status });
  }

  const nextTotal = addMoney(normalizeItems(payload).map((item) => item.amount));
  const transferSummary = calculateSwiftTransferSummary(nextTotal, existingDetail.swifts);
  if (transferSummary.isOverpaid) {
    throw badRequest('付款明细总额不能小于已关联的SWIFT累计金额');
  }

  const processedItems = await processDetailItems({
    // The editor also posts order-preview suggestions as receiptId. Only a
    // persisted link on the locked detail is an existing explicit choice.
    items: normalizeItems(payload).map(item => ({
      ...item,
      suggested: !existingDetail.items.some(old => old.receiptId && old.receiptId === item.receiptId),
    })),
    currentUser,
    imagePath: imagePath || existingDetail.imageUrl || null,
    imageName: imageName || existingDetail.imageName || null,
    autoCreateNote: '由付款明细自动创建',
    receiptMatchOptions: {
      statuses: [ReceiptStatus.SR_Received, ReceiptStatus.Waiting_SWIFT, ReceiptStatus.Bank_Transfer],
      requireAmountTolerance: false,
    },
    editingDetailId: detailId,
    tx,
  });
  await tx.detailHistory.create({
    data: {
      detailId,
      date: existingDetail.date,
      items: JSON.stringify(existingDetail.items),
      imageUrl: existingDetail.imageUrl,
      imageName: existingDetail.imageName,
      status: existingDetail.status,
      note: historyNote,
      createdBy: currentUser.id,
    },
  });

  await tx.detailItem.deleteMany({ where: { detailId } });
  const agentId = await resolveAccessiblePaymentAgentId(currentUser, payload.agentId ?? existingDetail.agentId);

  const nextDetail = await tx.detail.update({
    where: { id: detailId },
    data: {
      date: payload.date ? new Date(payload.date) : null,
      agentId,
      imageUrl: imagePath || existingDetail.imageUrl,
      imageName: imageName || existingDetail.imageName,
      totalAmount: nextTotal,
      items: {
        create: processedItems.items,
      },
    },
    include: {
      items: { include: { receipt: true } },
    },
  });

  const receiptIds = nextDetail.items
    .map((item) => item.receiptId)
    .filter((receiptId): receiptId is string => Boolean(receiptId));
  await setReceiptsStatus(tx as DbTransactionClient, receiptIds, getReceiptStatusAfterDetailUpdate(existingDetail.status));

  if (existingDetail.swifts.length > 0) {
    const summary = await syncSwiftTransferState(tx, detailId, await getSwiftFeePerCopy());
    nextDetail.status = summary.status;
  }

  return { detail: nextDetail, touchedOrderIds: processedItems.touchedOrderIds };
}

export async function createDetailRecord(params: {
  currentUser: CurrentUser;
  payload: DetailPayload;
  imagePath?: string | null;
  imageName?: string | null;
  mode: 'confirm' | 'direct-create';
}) {
  const { currentUser, payload, imagePath, imageName, mode } = params;
  if (mode === 'confirm' && !payload.agentId) {
    throw badRequest('请选择付款代理');
  }

  const effectiveDate = payload.date
    ? new Date(payload.date)
    : (mode === 'direct-create'
      ? (() => {
          const serverToday = new Date();
          serverToday.setHours(0, 0, 0, 0);
          return serverToday;
        })()
      : null);

  const result = await runInTransaction(async (tx) => {
    const processedItems = await processDetailItems({
      items: normalizeItems(payload, mode === 'confirm'),
      currentUser,
      imagePath: imagePath || null,
      imageName: imageName || null,
      autoCreateNote: mode === 'direct-create' ? '由付款明细直接创建' : '由付款明细自动创建',
      requiredExplicitReceiptStatus: mode === 'direct-create' ? ReceiptStatus.SR_Received : undefined,
      tx,
    });
    const agentId = await resolveAccessiblePaymentAgentId(currentUser, payload.agentId);
    const created = await tx.detail.create({
      data: {
        date: effectiveDate,
        agentId,
        status: DetailStatus.Waiting_SWIFT,
        sourceMode: mode === 'direct-create' ? DetailSourceMode.DIRECT : DetailSourceMode.OCR,
        imageUrl: mode === 'direct-create' ? null : (imagePath || null),
        imageName: mode === 'direct-create' ? null : (imageName || null),
        totalAmount: processedItems.items.reduce((sum, item) => sum + item.amount, 0),
        createdBy: currentUser.id,
        items: {
          create: processedItems.items,
        },
      },
      include: {
        items: { include: { receipt: true } },
        creator: { select: { id: true, name: true, email: true } },
      },
    });

    const receiptIds = created.items
      .map((item) => item.receiptId)
      .filter((receiptId): receiptId is string => Boolean(receiptId));
    await setReceiptsWaitingSwift(tx, receiptIds);
    for (const receiptId of processedItems.createdReceiptIds) {
      await projectPaymentReceiptInTransaction(tx, {
        receiptId,
        actorId: currentUser.id,
      });
    }
    if (created.imageUrl) {
      await attachUploadedAssetByPath({
        client: tx,
        path: created.imageUrl,
        attachedType: UploadedAssetAttachmentType.DETAIL,
        attachedId: created.id,
      });
    }

    for (const orderId of processedItems.touchedOrderIds) await updateOrderBalance(orderId, tx);
    return { detail: created, touchedOrderIds: processedItems.touchedOrderIds };
  });

  try {
    const previewImage = await ensureDetailPreviewImage(result.detail.id);
    result.detail.imageUrl = previewImage.path;
    result.detail.imageName = previewImage.name;
  } catch (error) {
    logger.error('Ensure payment detail preview image failed', error);
  }

  await recordAuditEvent({
    action: mode === 'direct-create' ? auditActions.DETAIL_CREATE_DIRECT : auditActions.DETAIL_CREATE,
    actorId: currentUser.id,
    targetType: auditTargetTypes.DETAIL,
    targetId: result.detail.id,
  });

  return {
    data: result.detail,
    message: mode === 'direct-create' ? '付款明细已直接创建' : undefined,
  };
}

export async function updateDetailRecord(params: {
  currentUser: CurrentUser;
  detailId: string;
  payload: DetailPayload;
  imagePath?: string | null;
  imageName?: string | null;
  txClient?: DbTransactionClient | typeof db;
  skipAudit?: boolean;
  historyNote?: string;
}) {
  const { currentUser, detailId, payload, imagePath, imageName, txClient, skipAudit = false, historyNote = '重新识别前保存' } = params;
  if (!detailId) {
    throw badRequest('缺少明细ID');
  }

  const applyAndRecalculate = async (tx: DbTransactionClient | typeof db) => {
    const result = await applyDetailUpdate({
        tx,
        currentUser,
        detailId,
        payload,
        imagePath,
        imageName,
        historyNote,
      });
    for (const orderId of [...result.touchedOrderIds].sort()) await updateOrderBalance(orderId, tx);
    return result;
  };
  const result = txClient && txClient !== db
    ? await applyAndRecalculate(txClient)
    : await runInTransaction(applyAndRecalculate, { isolationLevel: 'ReadCommitted' });

  if (!skipAudit) {
    await recordAuditEvent({
      action: auditActions.DETAIL_UPDATE,
      actorId: currentUser.id,
      targetType: auditTargetTypes.DETAIL,
      targetId: detailId,
    });
  }

  return { data: result.detail, touchedOrderIds: result.touchedOrderIds };
}
