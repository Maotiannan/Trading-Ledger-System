import { canDeletePaymentDetailStatus } from '@/lib/ledger-action-policy';
import {
  DeletionStatus,
  DeletionTargetType,
  DetailStatus,
  ReceiptStatus,
  UserRole,
} from '@prisma/client';
import { db } from '@/lib/db';
import { canAccessOwnedResourceAsync } from '@/lib/ownership';
import { recordAuditEvent, recordAuditEventInTransaction } from '@/lib/audit';
import { auditActions } from '@/lib/audit-catalog';
import { updateOrderBalance } from '@/lib/matching';
import { assertReceiptRemovalDoesNotStrandTransfer } from '@/lib/order-balance-service';
import { lockReceiptBalances } from '@/lib/order-balance-lock';
import { createApiError } from '@/lib/api-error';
import { runFinancialTransaction as runInTransaction, type DbTransactionClient } from '@/lib/transaction';
import type { CurrentUser } from '@/lib/request-auth';
import { addMoney, moneyToNumber } from '@/lib/money';
import { cancelSourceNotificationsInTransaction } from '@/lib/email/email-notification-projector';
import { pauseWhatsAppForDeletion } from '@/lib/whatsapp/whatsapp-deletion';
import { getSwiftFeePerCopy, lockSwiftDetail, syncSwiftTransferState } from '@/lib/swift-transfer-service';
import { protectTransferDetail, protectTransferReceipt } from '@/lib/signed-balance-transfer-guards';
import { releaseSignedTransfer } from '@/lib/signed-balance-transfer';

const AUTO_DETAIL_RECEIPT_NOTES = new Set(['由付款明细自动创建', '由付款明细直接创建']);

export type DeletionActor = CurrentUser;

export type DeletionReviewAction = 'approve' | 'reject';

function assertAdmin(currentUser: DeletionActor): void {
  if (currentUser.role !== UserRole.ADMIN) {
    throw createApiError({
      code: 'FORBIDDEN',
      status: 403,
      message: '只有管理员可以审批',
      detail: { role: currentUser.role },
    });
  }
}

export function ensureDeletionTargetType(targetType: string): DeletionTargetType {
  if (
    targetType === DeletionTargetType.RECEIPT ||
    targetType === DeletionTargetType.DETAIL ||
    targetType === DeletionTargetType.SWIFT
  ) {
    return targetType;
  }

  throw createApiError({
    code: 'INVALID_TARGET_TYPE',
    status: 400,
    message: '无效的删除目标类型',
    detail: { targetType },
  });
}

function getDeletionBlockedStatusMessage(status: string): string | null {
  if (status === 'RECEIVED') {
    return 'RECEIVED状态下禁止删除';
  }
  if (status === 'Bank_Transfer') {
    return 'Bank_Transfer状态下禁止删除';
  }
  return null;
}

async function assertDeletionRequestableTarget(
  currentUser: DeletionActor,
  targetType: DeletionTargetType,
  targetId: string
): Promise<void> {
  if (targetType === DeletionTargetType.RECEIPT) {
    const receipt = await db.receipt.findUnique({ where: { id: targetId } });
    if (!receipt) {
      throw createApiError({
        code: 'RESOURCE_NOT_FOUND',
        status: 400,
        message: '收据不存在',
        detail: { targetType, targetId },
      });
    }
    const canRequestSigningPendingDeletion =
      receipt.status === ReceiptStatus.SIGNING_PENDING
      && (currentUser.role === UserRole.ADMIN || receipt.createdBy === currentUser.id);
    if (!canRequestSigningPendingDeletion && !(await canAccessOwnedResourceAsync(receipt.managedById || receipt.createdBy, currentUser))) {
      throw createApiError({
        code: 'FORBIDDEN',
        status: 403,
        message: '无权申请删除该收据',
        detail: { targetType, targetId, createdBy: receipt.createdBy },
      });
    }

    const blockedMessage = getDeletionBlockedStatusMessage(receipt.status);
    if (blockedMessage && !(receipt.status === ReceiptStatus.RECEIVED && currentUser.role === UserRole.ADMIN)) {
      throw createApiError({
        code: 'DELETION_NOT_ALLOWED',
        status: 400,
        message: blockedMessage,
        detail: { targetType, targetId, status: receipt.status },
      });
    }
    return;
  }

  if (targetType === DeletionTargetType.DETAIL) {
    const detail = await db.detail.findUnique({ where: { id: targetId } });
    if (!detail) {
      throw createApiError({
        code: 'RESOURCE_NOT_FOUND',
        status: 400,
        message: '付款明细不存在',
        detail: { targetType, targetId },
      });
    }
    if (!(await canAccessOwnedResourceAsync(detail.managedById || detail.createdBy, currentUser))) {
      throw createApiError({
        code: 'FORBIDDEN',
        status: 403,
        message: '无权申请删除该明细',
        detail: { targetType, targetId, createdBy: detail.createdBy },
      });
    }

    if (!canDeletePaymentDetailStatus(detail.status)) {
      const blockedMessage = getDeletionBlockedStatusMessage(detail.status)!;
      throw createApiError({
        code: 'DELETION_NOT_ALLOWED',
        status: 400,
        message: blockedMessage,
        detail: { targetType, targetId, status: detail.status },
      });
    }
    return;
  }

  const swift = await db.swift.findUnique({ where: { id: targetId } });
  if (!swift) {
    throw createApiError({
      code: 'RESOURCE_NOT_FOUND',
      status: 400,
      message: 'SWIFT不存在',
      detail: { targetType, targetId },
    });
  }
  if (!(await canAccessOwnedResourceAsync(swift.managedById || swift.createdBy, currentUser))) {
    throw createApiError({
      code: 'FORBIDDEN',
      status: 403,
      message: '无权申请删除该SWIFT',
      detail: { targetType, targetId, createdBy: swift.createdBy },
    });
  }
}

async function approveReceiptDeletion(
  tx: DbTransactionClient,
  targetId: string,
  actorId: string
): Promise<{ affectedOrderId: string | null }> {
  await lockReceiptBalances(tx, [targetId]);
  const receipt = await tx.receipt.findUnique({ where: { id: targetId } });
  if (!receipt) {
    return { affectedOrderId: null };
  }
  await protectTransferReceipt(tx, targetId, true);
  if (receipt.status === 'SIGNING_PENDING') await releaseSignedTransfer(tx, receipt.id, actorId, 'CANCELLED');

  const affectedDetailItems = await tx.detailItem.findMany({
    where: { receiptId: targetId },
    select: { detailId: true },
  });
  await assertReceiptRemovalDoesNotStrandTransfer(tx, receipt.orderId, receipt.usd, receipt.status);
  const affectedDetailIds = Array.from(new Set(affectedDetailItems.map((row) => row.detailId)));
  for (const detailId of affectedDetailIds.sort()) {
    await lockSwiftDetail(tx, detailId);
  }

  await tx.receiptHistory.create({
    data: {
      receiptId: targetId,
      receiptNo: receipt.receiptNo,
      date: receipt.date,
      tel: receipt.tel,
      usd: receipt.usd,
      invNo: receipt.invNo,
      orderNo: receipt.orderNo,
      payer: receipt.payer,
      imageUrl: receipt.imageUrl,
      imageName: receipt.imageName,
      status: receipt.status,
      note: '删除前保存',
      createdBy: actorId,
    },
  });

  await cancelSourceNotificationsInTransaction(tx, {
    receiptId: targetId,
    actorId,
    reason: 'SOURCE_DELETED',
  });
  await tx.detailItem.deleteMany({ where: { receiptId: targetId } });
  await tx.receipt.delete({ where: { id: targetId } });
  if (receipt.orderId) await updateOrderBalance(receipt.orderId, tx);

  for (const detailId of affectedDetailIds) {
    const remainItems = await tx.detailItem.findMany({
      where: { detailId },
      select: { amount: true },
    });
    const totalAmount = moneyToNumber(addMoney(remainItems.map((item) => item.amount)));
    await tx.detail.update({
      where: { id: detailId },
      data: { totalAmount },
    });
    const summary = await syncSwiftTransferState(tx, detailId, await getSwiftFeePerCopy());
    if (summary.isOverpaid) {
      throw createApiError({
        code: 'BAD_REQUEST', status: 400,
        message: '删除收据后付款明细金额将小于已关联SWIFT累计金额，请先调整SWIFT',
      });
    }
  }

  return { affectedOrderId: receipt.orderId };
}

async function approveDetailDeletion(
  tx: DbTransactionClient,
  targetId: string,
  actorId: string,
): Promise<void> {
  const detail = await tx.detail.findUnique({
    where: { id: targetId },
    include: { items: true },
  });
  if (!detail) {
    return;
  }

  const receiptIds = Array.from(
    new Set(detail.items.map((item) => item.receiptId).filter((id): id is string => Boolean(id)))
  );
  await lockReceiptBalances(tx, receiptIds);
  await lockSwiftDetail(tx, targetId);
  await protectTransferDetail(tx, targetId);
  const currentDetail = await tx.detail.findUnique({ where: { id: targetId }, include: { items: true } });
  if (!currentDetail) return;
  const currentReceiptIds = [...new Set(currentDetail.items.map((item) => item.receiptId).filter(Boolean))].sort();
  if (JSON.stringify(currentReceiptIds) !== JSON.stringify([...receiptIds].sort())) {
    throw createApiError({ code: 'CONFLICT', status: 409, message: '付款明细关联已变化，请刷新后重试' });
  }
  const receipts = receiptIds.length > 0
    ? await tx.receipt.findMany({
        where: { id: { in: receiptIds } },
        select: {
          id: true,
          note: true,
          orderId: true,
          usd: true,
          status: true,
          createdBy: true, managedById: true,
        },
      })
    : [];
  for (const item of detail.items) {
    if (item.receiptId) {
      await tx.receipt.update({
        where: { id: item.receiptId },
        data: { status: ReceiptStatus.SR_Received },
      });
    }
  }

  await tx.detailItem.deleteMany({ where: { detailId: targetId } });
  await tx.detail.delete({ where: { id: targetId } });

  const affectedOrderIds = new Set<string>();
  const autoOrderCandidates = new Set<string>();

  for (const receipt of receipts) {
    if (receipt.orderId) {
      affectedOrderIds.add(receipt.orderId);
    }

    const isAutoCreatedByDetail =
      AUTO_DETAIL_RECEIPT_NOTES.has(String(receipt.note || '')) &&
      receipt.createdBy === detail.createdBy;
    if (!isAutoCreatedByDetail) {
      continue;
    }

    const stillLinkedCount = await tx.detailItem.count({
      where: { receiptId: receipt.id },
    });
    if (stillLinkedCount > 0) {
      continue;
    }

    await cancelSourceNotificationsInTransaction(tx, {
      receiptId: receipt.id,
      actorId,
      reason: 'SOURCE_DELETED',
    });
    await assertReceiptRemovalDoesNotStrandTransfer(tx, receipt.orderId, receipt.usd, receipt.status);
    await tx.receipt.delete({ where: { id: receipt.id } });
    if (receipt.orderId) {
      autoOrderCandidates.add(receipt.orderId);
    }
  }

  for (const orderId of autoOrderCandidates) {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        invoice: { select: { invNo: true } },
        _count: { select: { receipts: true } },
      },
    });
    if (!order) continue;
    if (order.invoice.invNo !== 'Un_Associated') continue;
    if (Number(order.amount) !== 0) continue;
    if (order._count.receipts > 0) continue;

    await tx.order.delete({ where: { id: orderId } });
    affectedOrderIds.delete(orderId);
  }

  for (const orderId of affectedOrderIds) {
    await updateOrderBalance(orderId, tx);
  }
}

async function approveSwiftDeletion(
  tx: DbTransactionClient,
  targetId: string
): Promise<void> {
  const swift = await tx.swift.findUnique({ where: { id: targetId } });
  if (!swift) {
    return;
  }

  await lockSwiftDetail(tx, swift.detailId);
  await tx.swift.delete({ where: { id: targetId } });
  await syncSwiftTransferState(tx, swift.detailId, await getSwiftFeePerCopy());
}

export async function listDeletionRequests(currentUser: DeletionActor) {
  return db.deletionRequest.findMany({
    where: currentUser.role === UserRole.USER ? { requestedBy: currentUser.id } : undefined,
    include: {
      requester: { select: { id: true, name: true, email: true } },
      approver: { select: { id: true, name: true, email: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
}

export async function createDeletionRequest({
  currentUser,
  targetType,
  targetId,
  reason,
}: {
  currentUser: DeletionActor;
  targetType: string;
  targetId: string;
  reason?: string | null;
}) {
  if (!targetType || !targetId) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: '缺少必要参数',
      detail: { targetType, targetId },
    });
  }

  const normalizedTargetType = ensureDeletionTargetType(targetType);
  const existingRequest = await db.deletionRequest.findFirst({
    where: { targetType: normalizedTargetType, targetId },
    select: { id: true, status: true },
  });
  if (existingRequest) {
    throw createApiError({
      code: 'DELETION_REQUEST_EXISTS',
      status: 400,
      message: `该记录已存在删除申请（${existingRequest.status}），不可重复申请`,
      detail: {
        requestId: existingRequest.id,
        status: existingRequest.status,
        targetType: normalizedTargetType,
        targetId,
      },
    });
  }

  await assertDeletionRequestableTarget(currentUser, normalizedTargetType, targetId);

  const deletionRequest = await runInTransaction(async tx => {
    if (normalizedTargetType === DeletionTargetType.RECEIPT) {
      await lockReceiptBalances(tx, [targetId]);
      await protectTransferReceipt(tx, targetId, true);
    }
    if (normalizedTargetType === DeletionTargetType.DETAIL) {
      await lockSwiftDetail(tx, targetId);
      await protectTransferDetail(tx, targetId);
    }
    const request = await tx.deletionRequest.create({
      data: {
        targetType: normalizedTargetType,
        targetId,
        reason,
        requestedBy: currentUser.id,
        status: DeletionStatus.PENDING,
      },
      include: {
        requester: { select: { id: true, name: true, email: true } },
      },
    });
    await pauseWhatsAppForDeletion(tx, normalizedTargetType, targetId);
    return request;
  });

  await recordAuditEvent({
    action: auditActions.DELETION_REQUEST_CREATE,
    actorId: currentUser.id,
    targetType: normalizedTargetType,
    targetId,
    metadata: { requestId: deletionRequest.id },
  });

  return deletionRequest;
}

export async function reviewDeletionRequest({
  currentUser,
  action,
  requestId,
}: {
  currentUser: DeletionActor;
  action: DeletionReviewAction;
  requestId: string;
}) {
  assertAdmin(currentUser);

  if (!requestId) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: '缺少申请ID',
    });
  }

  const existingRequest = await db.deletionRequest.findUnique({
    where: { id: requestId },
  });
  if (!existingRequest) {
    throw createApiError({
      code: 'DELETION_REQUEST_NOT_FOUND',
      status: 400,
      message: '申请不存在',
      detail: { requestId },
    });
  }

  if (existingRequest.status !== DeletionStatus.PENDING) {
    throw createApiError({
      code: 'DELETION_REQUEST_ALREADY_PROCESSED',
      status: 400,
      message: '该申请已处理',
      detail: { requestId, status: existingRequest.status },
    });
  }

  await runInTransaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM DeletionRequest WHERE id = ${requestId} FOR UPDATE`;
    const requestInTx = await tx.deletionRequest.findUnique({
      where: { id: requestId },
    });
    if (!requestInTx || requestInTx.status !== DeletionStatus.PENDING) {
      throw createApiError({
        code: 'DELETION_REQUEST_STATE_CHANGED',
        status: 409,
        message: '删除申请状态已变化，请刷新后重试',
        detail: { requestId, status: requestInTx?.status ?? null },
      });
    }

    if (action === 'approve') {
      if (requestInTx.targetType === DeletionTargetType.RECEIPT) {
        await approveReceiptDeletion(tx, requestInTx.targetId, currentUser.id);
      } else if (requestInTx.targetType === DeletionTargetType.DETAIL) {
        await approveDetailDeletion(tx, requestInTx.targetId, currentUser.id);
      } else if (requestInTx.targetType === DeletionTargetType.SWIFT) {
        await approveSwiftDeletion(tx, requestInTx.targetId);
      }
    }

    await tx.deletionRequest.update({
      where: { id: requestId },
      data: {
        status: action === 'approve' ? DeletionStatus.APPROVED : DeletionStatus.REJECTED,
        approvedBy: currentUser.id,
        approvedAt: new Date(),
      },
    });
    await recordAuditEventInTransaction(tx, {
      action: action === 'approve' ? auditActions.DELETION_REQUEST_APPROVE : auditActions.DELETION_REQUEST_REJECT,
      actorId: currentUser.id, targetType: requestInTx.targetType, targetId: requestInTx.targetId, metadata: { requestId },
    });
  }, { isolationLevel: 'ReadCommitted' });

  return { message: action === 'approve' ? '删除成功，状态已回退' : '申请已拒绝' };
}
