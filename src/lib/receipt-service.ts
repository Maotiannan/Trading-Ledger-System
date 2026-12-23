import { createHash } from 'node:crypto';
import {bindBuyer} from './relocation/collection';
import { DetailStatus, Prisma, ReceiptStatus, UploadedAssetAttachmentType, UserRole } from '@prisma/client';
import { db } from '@/lib/db';
import { canAccessOwnedResourceAsync } from '@/lib/ownership';
import { recordAuditEvent } from '@/lib/audit';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { createApiError } from '@/lib/api-error';
import { buildReceiptVisibilityWhere } from '@/lib/resource-visibility';
import { runFinancialTransaction as runInTransaction, type DbTransactionClient } from '@/lib/transaction';
import { createOrder, ensureDepositPoolInvoice, findMatchingOrder, updateOrderBalance } from '@/lib/matching';
import { resolveCustomer } from '@/lib/customer-matching';
import { formatCustomerPayerLabel } from '@/lib/customer-display';
import { syncOrderAliases } from '@/lib/order-alias-db';
import type { ReceiptEditablePatch } from '@/lib/receipt-edit-types';
import { applyReceiptEditInTransaction } from '@/lib/receipt-edit-apply-service';
import type { CurrentUser } from '@/lib/request-auth';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import type { ReceiptPayload } from '@/lib/validators';
import { attachUploadedAssetByPath } from '@/lib/uploaded-asset-service';
import { projectPaymentReceiptInTransaction } from '@/lib/email/email-notification-projector';
import { getSwiftFeePerCopy, lockSwiftDetail, syncSwiftTransferState } from '@/lib/swift-transfer-service';
import { syncDetailReceiptStatuses, transferConflict } from '@/lib/signed-balance-transfer-guards';
import { sourceReceiptCustomer } from '@/lib/integrations/mucont-invoice-customer';
import { lockMatchingCustomer, lockMatchingOrder, systemOrderConflict } from '@/lib/ledger-matching-scope';
import { promoteUnassociatedDepositOrder } from '@/lib/deposit-order-routing';

function badRequest(message: string, detail?: unknown) {
  return createApiError({ code: 'BAD_REQUEST', status: 400, message, detail });
}

function forbidden(message: string, detail?: unknown) {
  return createApiError({ code: 'FORBIDDEN', status: 403, message, detail });
}

function isReceiptNoUniqueError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; meta?: { target?: unknown } };
  if (candidate.code !== 'P2002') return false;
  const target = candidate.meta?.target;
  return Array.isArray(target)
    ? target.includes('receiptNo')
    : String(target || '').includes('receiptNo');
}

function receiptNoConflict(receiptNo: string | null | undefined) {
  const normalizedReceiptNo = receiptNo?.trim() || null;
  return createApiError({
    code: 'CONFLICT',
    status: 409,
    message: '收据号已存在，请换一个编号',
    detail: { receiptNo: normalizedReceiptNo },
  });
}

function parseEditableDateValue(date: string | null | undefined): Date | null {
  if (date == null) {
    return null;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw badRequest('收据日期格式无效', { date });
  }

  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw badRequest('收据日期格式无效', { date });
  }

  return parsed;
}

async function getReceiptOwnerVisibleIds(currentUser: CurrentUser): Promise<string[]> {
  const scope = await getHierarchyScope(currentUser);
  return Array.from(scope.ownerVisibleIds);
}

async function createDepositOrder(tx: DbTransactionClient, params: {
  orderNo: string;
  usd: number;
  customerId: string | null;
  customerMark: string | null;
  customerName: string | null;
  customerPhone: string | null;
  customerCity: string | null;
  needsCustomerFix: boolean;
  currentUserId: string;
}): Promise<string> {
  const defaultInvoiceId = await ensureDepositPoolInvoice(params.currentUserId, tx);
  const depositOrder = await tx.order.create({
    data: {
      invoiceId: defaultInvoiceId,
      orderNo: params.orderNo,
      amount: 0,
      orderBalance: -params.usd,
      createdBy: params.currentUserId,
      customerId: params.customerId,
      customerMark: params.customerMark,
      customerName: params.customerName,
      customerPhone: params.customerPhone,
      customerCity: params.customerCity,
      needsCustomerFix: params.needsCustomerFix,
    },
  }).catch(systemOrderConflict);
  await syncOrderAliases(tx, depositOrder.id, params.orderNo);
  return depositOrder.id;
}

export async function createReceiptRecord(params: {
  currentUser: CurrentUser;
  payload: ReceiptPayload;
  imagePath?: string | null;
  imageName?: string | null;
  mode: 'confirm' | 'direct-create';
  operationId?: string | null;
}) {
  const { currentUser, payload, imagePath, imageName, mode } = params;
  const {
    customerMark,
    customerName,
    customerId,
    customerPhone,
    customerCity,
    receiptNo,
    orderNo,
    usd,
  } = payload;

  if (!customerMark || !customerMark.trim()) {
    throw badRequest('客户MARK不能为空');
  }

  const normalizedReceiptNo = receiptNo?.trim() || null;
  if (params.operationId != null && !/^[a-zA-Z0-9_-]{8,100}$/.test(params.operationId)) {
    throw badRequest('无效收款请求 / Invalid receipt request');
  }
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const auditId = params.operationId ? 'receipt:' + digest([currentUser.id, params.operationId]) : undefined;
  const fingerprint = digest([mode, Object.entries(payload).sort(([a], [b]) => a.localeCompare(b)), imagePath, imageName]);
  if (normalizedReceiptNo && !auditId) {
    const existingReceipt = await db.receipt.findUnique({
      where: { receiptNo: normalizedReceiptNo },
      select: { id: true },
    });
    if (existingReceipt) throw receiptNoConflict(normalizedReceiptNo);
  }

  const normalizedOrderNo = typeof orderNo === 'string' ? orderNo : null;

  const effectiveDate = payload.date
    ? new Date(payload.date)
    : (mode === 'direct-create'
      ? (() => {
          const serverToday = new Date();
          serverToday.setHours(0, 0, 0, 0);
          return serverToday;
        })()
      : null);

  let receipt;
  try {
    receipt = await runInTransaction(async (tx) => {
      const ownerIds = [...(await getHierarchyScope(currentUser, tx)).ownerVisibleIds];
      // Also serialize retries by actor on databases initialized from schema only,
      // where the financial mutex seed may not exist. Re-read the winner after waiting.
      if (auditId) await tx.$queryRaw`SELECT id FROM User WHERE id = ${currentUser.id} FOR UPDATE`;
      const prior = auditId && await tx.auditLog.findUnique({ where: { id: auditId } });
      if (prior) {
        if (prior.actorId !== currentUser.id || prior.action !== auditActions.RECEIPT_CREATE ||
          !prior.targetId || (prior.metadata as { fingerprint?: string } | null)?.fingerprint !== fingerprint) {
          throw createApiError({ code: 'CONFLICT', status: 409, message: '收款请求内容不一致 / Receipt request changed' });
        }
        const created = await tx.receipt.findFirst({
          where: { id: prior.targetId, createdBy: currentUser.id, ...buildReceiptVisibilityWhere(ownerIds) },
          include: { creator: { select: { id: true, name: true, email: true } } },
        });
        if (!created) throw forbidden('无法访问原收款 / Original receipt unavailable');
        return { created, orderId: created.orderId, needsCustomerFix: created.needsCustomerFix };
      }
      const matchedOrder = await findMatchingOrder(normalizedOrderNo, ownerIds, tx);
      if (matchedOrder) await lockMatchingOrder(tx, ownerIds, matchedOrder.orderId);
      const effectiveOrderNo = matchedOrder?.orderNo || normalizedOrderNo;
      const buyer = await bindBuyer(tx,currentUser,matchedOrder?.orderId||null,customerId,customerMark.trim());
      if(buyer&&buyer.customerMark!==customerMark.trim())throw badRequest('所选客户与唛头不一致 / Buyer and MARK do not match');
      const customerResolution = buyer || await resolveCustomer({
        customerMark,
        customerName: customerName || null,
        customerId: customerId || null,
        customerOrderNo: effectiveOrderNo,
        ownerIds,
      }, tx);
      if(!buyer) await lockMatchingCustomer(tx, ownerIds, customerResolution.customerId);
      const effectiveInvNo = matchedOrder ? (payload.invNo || null) : null;
      const effectivePayer = formatCustomerPayerLabel({
        name: customerResolution.customerPayerName,
        mark: customerResolution.customerMark,
      }) || (payload.payer || null);
      let orderId: string | null = matchedOrder?.orderId || null;
      if (payload.isDeposit && effectiveOrderNo && !matchedOrder) {
        orderId = await createDepositOrder(tx, {
          orderNo: effectiveOrderNo,
          usd,
          customerId: customerResolution.customerId,
          customerMark: customerResolution.customerMark,
          customerName: customerResolution.customerName,
          customerPhone: customerResolution.customerPhone,
          customerCity: customerResolution.customerCity,
          needsCustomerFix: customerResolution.needsCustomerFix,
          currentUserId: currentUser.id,
        });
      }

      if (!orderId && effectiveOrderNo) {
        orderId = await createOrder(effectiveOrderNo, currentUser.id, tx);
      }
      const promoted = payload.isDeposit && matchedOrder && orderId
        ? await promoteUnassociatedDepositOrder(tx, orderId, currentUser.id)
        : false;
      const sourceCustomer = buyer || await sourceReceiptCustomer(tx, orderId, customerId);
      const boundCustomer = sourceCustomer || customerResolution;
      const boundPayer = sourceCustomer ? formatCustomerPayerLabel({ name: sourceCustomer.customerPayerName, mark: sourceCustomer.customerMark }) : effectivePayer;

      const created = await tx.receipt.create({
        data: {
          receiptNo: normalizedReceiptNo,
          date: effectiveDate,
          tel: payload.tel || null,
          usd,
          invNo: promoted ? null : effectiveInvNo,
          orderNo: effectiveOrderNo,
          payer: boundPayer,
          customerId: boundCustomer.customerId,
          customerMark: boundCustomer.customerMark,
          customerName: boundCustomer.customerName,
          customerPhone: boundCustomer.customerPhone,
          customerCity: boundCustomer.customerCity,
          needsCustomerFix: boundCustomer.needsCustomerFix,
          isDeposit: payload.isDeposit || false,
          status: ReceiptStatus.SR_Received,
          imageUrl: imagePath || null,
          imageName: imageName || null,
          orderId,
          createdBy: currentUser.id,
        },
        include: {
          creator: { select: { id: true, name: true, email: true } },
        },
      });

      if (orderId && !sourceCustomer && !await tx.order.findFirst?.({where:{id:orderId,paymentAllocationMode:true,customerId:customerResolution.customerId},select:{id:true}}) && !await tx.orderPaymentAttribution?.count({where:{orderId,closedAt:null}})) {
        await tx.order.update({
          where: { id: orderId },
          data: {
            customerId: customerResolution.customerId,
            customerMark: customerResolution.customerMark,
            customerName: customerResolution.customerName,
            customerPhone: customerResolution.customerPhone,
            customerCity: customerResolution.customerCity,
            needsCustomerFix: customerResolution.needsCustomerFix,
          },
        });
      }
      if (created.imageUrl) {
        await attachUploadedAssetByPath({
          client: tx,
          path: created.imageUrl,
          attachedType: UploadedAssetAttachmentType.RECEIPT,
          attachedId: created.id,
        });
      }
      await projectPaymentReceiptInTransaction(tx, {
        receiptId: created.id,
        actorId: currentUser.id,
      });

      if (orderId) await updateOrderBalance(orderId, tx);

      await tx.auditLog.create({ data: {
        id: auditId, action: auditActions.RECEIPT_CREATE, actorId: currentUser.id,
        targetType: auditTargetTypes.RECEIPT, targetId: created.id,
        metadata: auditId ? { mode, fingerprint } : { mode },
      } });
      return { created, orderId, needsCustomerFix: boundCustomer.needsCustomerFix };
    });
  } catch (error) {
    if (isReceiptNoUniqueError(error)) {
      throw receiptNoConflict(normalizedReceiptNo);
    }
    throw error;
  }

  return {
    data: receipt.created,
    message: receipt.needsCustomerFix
      ? '请修复客户信息'
      : (mode === 'direct-create' ? '收据已直接创建' : undefined),
  };
}

export async function updateReceiptRecord(params: {
  currentUser: CurrentUser;
  receiptId: string;
  payload: ReceiptEditablePatch;
  imagePath?: string | null;
  imageName?: string | null;
  expectedBalanceTransferId?: string | null;
}) {
  const {
    currentUser,
    receiptId,
    payload,
    imagePath,
    imageName,
    expectedBalanceTransferId,
  } = params;
  void imagePath;
  void imageName;

  if (currentUser.role !== UserRole.ADMIN) {
    throw forbidden('只有管理员可以直接修改收据', {
      role: currentUser.role,
      receiptId,
    });
  }
  if (!receiptId) {
    throw badRequest('缺少收据ID');
  }
  const nextDate = parseEditableDateValue(payload.date);

  const existingReceipt = await db.receipt.findUnique({
    where: { id: receiptId },
  });
  if (!existingReceipt) {
    throw createApiError({
      code: 'RESOURCE_NOT_FOUND',
      status: 400,
      message: '收据不存在',
      detail: { receiptId },
    });
  }
  const ownerVisibleIds = await getReceiptOwnerVisibleIds(currentUser);
  const visibleReceipt = await db.receipt.findFirst({
    where: {
      AND: [
        { id: receiptId },
        buildReceiptVisibilityWhere(ownerVisibleIds),
      ],
    },
    select: { id: true },
  });
  if (!visibleReceipt) {
    throw forbidden('无权修改该收据', {
      receiptId,
      ownerVisibleIds,
    });
  }
  if (existingReceipt.status === ReceiptStatus.Bank_Transfer) {
    throw badRequest('Bank_Transfer状态下禁止修改', { receiptId, status: existingReceipt.status });
  }

  let applied;
  try {
    applied = await runInTransaction((tx) => applyReceiptEditInTransaction({
      tx,
      currentUser,
      ownerIds: ownerVisibleIds,
      receiptId,
      patch: payload,
      nextDate,
      historyNote: '重新识别前保存',
      source: 'DIRECT_ADMIN_EDIT',
      expectedBalanceTransferId,
    }));
  } catch (error) {
    if (isReceiptNoUniqueError(error)) {
      throw receiptNoConflict(payload.receiptNo);
    }
    throw error;
  }

  return { data: applied.receipt };
}

export async function markReceiptReceived(params: {
  currentUser: CurrentUser;
  receiptId: string;
}) {
  const { currentUser, receiptId } = params;
  if (currentUser.role !== UserRole.ADMIN) {
    throw forbidden('只有管理员可以确认收据完成', {
      role: currentUser.role,
    });
  }
  if (!receiptId) {
    throw badRequest('缺少收据ID');
  }

  const existingReceipt = await db.receipt.findUnique({
    where: { id: receiptId },
    include: { generatedByBalanceTransfer: { select: { sourceReceiptId: true, sourceDetailId: true, state: true } } },
  });
  if (!existingReceipt) {
    throw createApiError({
      code: 'RESOURCE_NOT_FOUND',
      status: 400,
      message: '收据不存在',
      detail: { receiptId },
    });
  }
  if (!(await canAccessOwnedResourceAsync(existingReceipt.managedById || existingReceipt.createdBy, currentUser))) {
    throw forbidden('无权确认该收据完成', {
      receiptId,
      createdBy: existingReceipt.createdBy,
    });
  }
  if (existingReceipt.status === ReceiptStatus.RECEIVED) {
    throw badRequest('收据已完成，无需重复确认', {
      receiptId,
      status: existingReceipt.status,
    });
  }
  if (existingReceipt.status === ReceiptStatus.SIGNING_PENDING) {
    throw badRequest('签名未完成的收据不能进入业务流程', {
      receiptId,
      status: existingReceipt.status,
    });
  }

  const updated = await runInTransaction(async (tx) => {
    const edge = existingReceipt.generatedByBalanceTransfer?.sourceReceiptId
      ? await tx.balanceTransfer.findUnique({ where: { generatedReceiptId: receiptId } })
      : existingReceipt.generatedByBalanceTransfer;
    if (edge?.state === 'VOIDED') throw transferConflict('已作废的转移收据不能签收');
    const inherited = edge?.state === 'COMPLETED' && edge.sourceDetailId ? edge.sourceReceiptId : null;
    if (inherited) {
      const source = await tx.receipt.findUnique({ where: { id: inherited }, select: { managedById: true, createdBy: true } });
      if (!source || !(await canAccessOwnedResourceAsync(source.managedById || source.createdBy, currentUser, tx))) {
        throw forbidden('无权签收关联的原付款明细');
      }
    }
    const physicalId = inherited || receiptId;
    const linkedItems = await tx.detailItem.findMany({ where: { receiptId: physicalId }, select: { detailId: true } });
    if ((inherited && !linkedItems.some(item => item.detailId === edge?.sourceDetailId))
      || (existingReceipt.status === 'TRANSFERRED' && !linkedItems.length)) throw transferConflict('原付款明细关联已变化，不能签收');
    // Match SWIFT mutation lock order: parent detail first, then its receipts.
    for (const detailId of Array.from(new Set(linkedItems.map((item) => item.detailId))).sort()) {
      await lockSwiftDetail(tx, detailId);
    }
    if (inherited || existingReceipt.status === 'TRANSFERRED') {
      for (const detailId of new Set(linkedItems.map(item => item.detailId))) {
        await syncDetailReceiptStatuses(tx, detailId, [physicalId], ReceiptStatus.RECEIVED);
      }
    } else {
      await tx.receipt.update({ where: { id: receiptId }, data: { status: ReceiptStatus.RECEIVED } });
    }

    const detailItems = await tx.detailItem.findMany({
      where: { receiptId: physicalId },
      include: { detail: { include: { swifts: true, items: { include: { receipt: true } } } } },
    });

    for (const item of detailItems) {
      if (!item.detail) continue;
      if (item.detail.swifts.length > 0) {
        const summary = await syncSwiftTransferState(tx, item.detail.id, await getSwiftFeePerCopy());
        if (!summary.isComplete) throw badRequest('请先签收该付款明细的全部SWIFT并确认累计金额达标');
        continue;
      }
      if (!inherited && existingReceipt.status !== 'TRANSFERRED') {
        await syncDetailReceiptStatuses(tx, item.detail.id, [physicalId], ReceiptStatus.RECEIVED);
      }
      const allReceived = item.detail.items.every(
        (detailItem) => !detailItem.receipt || detailItem.receipt.status === ReceiptStatus.RECEIVED || detailItem.receipt.status === 'TRANSFERRED'
      );
      if (allReceived) {
        await tx.detail.update({
          where: { id: item.detail.id },
          data: { status: DetailStatus.RECEIVED },
        });
      }
    }

    return tx.receipt.findUniqueOrThrow({ where: { id: receiptId } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

  await recordAuditEvent({
    action: auditActions.RECEIPT_MARK_RECEIVED,
    actorId: currentUser.id,
    targetType: auditTargetTypes.RECEIPT,
    targetId: receiptId,
  });

  return { data: updated };
}
