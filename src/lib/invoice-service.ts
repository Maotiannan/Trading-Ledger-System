import {resizePending} from './relocation/resize';
import { executeMutationIntent } from '@/lib/mutation-intent';
import { invoicePayloadHash } from '@/lib/integrations/mucont-invoice-contract';
import { refreshPendingPaymentNotifications } from '@/lib/prepayments/notifications';
import { planInvoiceReturns, applyInvoiceReturns } from '@/lib/prepayments/invoice-returns';
import type { DbTransactionClient as Tx } from '@/lib/transaction';
import { UserRole } from '@prisma/client';
import { SYSTEM_POOL_INVOICE_NOS } from '@/lib/payment-type-classifier';
import { invoiceRevision } from '@/lib/integrations/mucont-invoice-access';
import { db } from '@/lib/db';
import { createApiError } from '@/lib/api-error';
import { recordAuditEvent, recordAuditEventInTransaction } from '@/lib/audit';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { updateOrderBalance } from '@/lib/matching';
import { editSourceInvoiceOrder } from '@/lib/integrations/mucont-invoice-service';
import { assertUnlinkedInvoice, assertUnlinkedOrders } from '@/lib/integrations/mucont-invoice-guard';
import { serializeOrderTokens } from '@/lib/tokenizer';
import { resolveCustomer } from '@/lib/customer-matching';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { canonicalizeOrderNo, normalizeOrderNo } from '@/lib/order-alias';
import { consolidateGroupedOrders, findOrderIdByNoOrAlias, syncOrderAliases } from '@/lib/order-alias-db';
import type { CurrentUser } from '@/lib/request-auth';
import { buildInvoiceVisibilityWhere, buildOrderVisibilityWhere } from '@/lib/resource-visibility';
import { runFinancialTransaction as runInTransaction } from '@/lib/transaction';
import { cancelSourceNotificationsInTransaction, projectInvoiceEventsInTransaction, refreshOrderLinkedNotificationsInTransaction } from '@/lib/email/email-notification-projector';

import { parseDateInput } from './invoice-import-service';
import { rematchAllOrders } from './invoice-rematch-service';

export { buildOrderVisibilityWhere, buildReceiptVisibilityWhere } from '@/lib/resource-visibility';
export * from './invoice-import-service';
export { previewInvoiceRematch, applyInvoiceRematch, rematchInvoices, type RematchConflictGroup } from './invoice-rematch-service';

function badRequest(message: string, detail?: unknown) {
  return createApiError({ code: 'BAD_REQUEST', status: 400, message, detail });
}

function notFound(message: string, detail?: unknown) {
  return createApiError({ code: 'RESOURCE_NOT_FOUND', status: 404, message, detail });
}

function conflict(message: string, detail?: unknown) {
  return createApiError({ code: 'CONFLICT', status: 400, message, detail });
}

function forbidden(message: string, detail?: unknown) {
  return createApiError({ code: 'FORBIDDEN', status: 403, message, detail });
}

export async function assignInvoiceToBranchAdmin(currentUser: CurrentUser, payload: {
  invoiceId: string;
  targetAdminId: string;
}) {
  if (currentUser.role !== UserRole.ADMIN) {
    throw forbidden('只有管理员可以分配账单归属');
  }

  const invoiceId = typeof payload.invoiceId === 'string' ? payload.invoiceId.trim() : '';
  const targetAdminId = typeof payload.targetAdminId === 'string' ? payload.targetAdminId.trim() : '';
  if (!invoiceId) {
    throw badRequest('账单ID不能为空');
  }
  if (!targetAdminId) {
    throw badRequest('目标管理员不能为空');
  }

  return runInTransaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM User WHERE id = ${targetAdminId} FOR UPDATE`;
    const scope = await getHierarchyScope(currentUser, tx);
    if (!scope.descendantIds.has(targetAdminId)) {
      throw forbidden('目标管理员不属于当前分支', { targetAdminId });
    }
    const targetAdmin = await tx.user.findFirst({
      where: { id: targetAdminId, role: UserRole.ADMIN, disabledAt: null },
      select: { id: true, email: true, level: true },
    });
    if (!targetAdmin) throw forbidden('目标管理员不属于当前分支或账号已停用', { targetAdminId });

    await tx.$queryRaw`SELECT id FROM Invoice WHERE id = ${invoiceId} FOR UPDATE`;
    const invoice = await tx.invoice.findFirst({
      where: { id: invoiceId, ...buildInvoiceVisibilityWhere(Array.from(scope.ownerVisibleIds)) },
      select: { id: true, invNo: true, createdBy: true, managedById: true,
        orders: { select: { id: true, createdBy: true, managedById: true } } },
    });
    if (!invoice) throw notFound('账单不存在或无权限修改', { invoiceId });
    const previousOwnerId = invoice.managedById || invoice.createdBy;
    const changed = previousOwnerId !== targetAdminId
      || invoice.orders.some((order) => (order.managedById || order.createdBy) !== targetAdminId);
    if (changed) {
      await tx.invoice.update({
        where: { id: invoiceId },
        data: { managedById: targetAdminId },
      });
      await tx.order.updateMany({
        where: { invoiceId },
        data: { managedById: targetAdminId },
      });
    }
    await recordAuditEventInTransaction(tx, {
      action: auditActions.INVOICE_ASSIGN_BRANCH_ADMIN,
      actorId: currentUser.id,
      targetType: auditTargetTypes.INVOICE,
      targetId: invoiceId,
      metadata: {
        invNo: invoice.invNo, previousOwnerId, nextOwnerId: targetAdminId,
        orderCount: invoice.orders.length, targetAdminEmail: targetAdmin.email,
        originalAuthorsUnchanged: true,
        previousOrderOwners: invoice.orders.map((order) => ({ id: order.id, ownerId: order.managedById || order.createdBy })),
      },
    });
    return { data: { invoiceId, targetAdminId }, message: changed ? '账单归属已分配' : '账单归属未变化' };
  });
}

export async function updateInvoiceDates(currentUser: CurrentUser, payload: {
  invoiceId: string;
  shipDate?: unknown;
  releaseDate?: unknown;
}) {
  const targetInvoiceId = typeof payload.invoiceId === 'string' ? payload.invoiceId.trim() : '';
  if (!targetInvoiceId) {
    throw badRequest('账单ID不能为空');
  }

  const scope = await getHierarchyScope(currentUser);
  const ownerIds = Array.from(scope.ownerVisibleIds);
  const visibleInvoice = await db.invoice.findFirst({
    where: {
      id: targetInvoiceId,
      ...buildInvoiceVisibilityWhere(ownerIds),
    },
    select: { id: true, shipDate: true, releaseDate: true },
  });
  if (!visibleInvoice) {
    throw notFound('账单不存在或无权限修改', { invoiceId: targetInvoiceId });
  }

  const shipDateRaw = Object.prototype.hasOwnProperty.call(payload, 'shipDate') ? payload.shipDate : undefined;
  const releaseDateRaw = Object.prototype.hasOwnProperty.call(payload, 'releaseDate') ? payload.releaseDate : undefined;
  const parsedShipDate = parseDateInput(shipDateRaw);
  const parsedReleaseDate = parseDateInput(releaseDateRaw);
  if (shipDateRaw !== undefined && shipDateRaw !== null && shipDateRaw !== '' && parsedShipDate === undefined) {
    throw badRequest('SHIP_DATE 格式错误，应为 YYYY-MM-DD');
  }
  if (releaseDateRaw !== undefined && releaseDateRaw !== null && releaseDateRaw !== '' && parsedReleaseDate === undefined) {
    throw badRequest('RELEASE_DATE 格式错误，应为 YYYY-MM-DD');
  }

  const updateData: { shipDate?: Date | null; releaseDate?: Date | null } = {};
  if (shipDateRaw !== undefined) updateData.shipDate = shipDateRaw === '' || shipDateRaw === null ? null : (parsedShipDate as Date);
  if (releaseDateRaw !== undefined) updateData.releaseDate = releaseDateRaw === '' || releaseDateRaw === null ? null : (parsedReleaseDate as Date);
  if (Object.keys(updateData).length === 0) {
    throw badRequest('缺少可更新字段');
  }

  const updated = await runInTransaction(async (tx) => {
    await assertUnlinkedInvoice(tx, targetInvoiceId);
    const row = await tx.invoice.update({
      where: { id: targetInvoiceId },
      data: updateData,
    });
    await projectInvoiceEventsInTransaction(tx, {
      invoiceId: targetInvoiceId,
      beforeShipDate: visibleInvoice.shipDate,
      beforeReleaseDate: visibleInvoice.releaseDate,
      actorId: currentUser.id,
    });
    return row;
  });
  await recordAuditEvent({
    action: auditActions.INVOICE_UPDATE_DATES,
    actorId: currentUser.id,
    targetType: auditTargetTypes.INVOICE,
    targetId: targetInvoiceId,
    metadata: {
      before: {
        shipDate: visibleInvoice.shipDate?.toISOString() || null,
        releaseDate: visibleInvoice.releaseDate?.toISOString() || null,
      },
      after: {
        shipDate: updated.shipDate?.toISOString() || null,
        releaseDate: updated.releaseDate?.toISOString() || null,
      },
    },
  });
  return { data: updated, message: '账单日期已更新' };
}

export async function updateInvoiceOrder(currentUser: CurrentUser, payload: {
  orderId: string;
  invNo?: string;
  orderNo?: string;
  amount?: number;
  customerMark?: string | null;
  customerName?: string | null;
  customerId?: string | null;
  customerPhone?: string | null;
  customerCity?: string | null;
}) {
  const orderId = payload.orderId;
  if (!orderId) {
    throw badRequest('订单ID不能为空');
  }

  const sourceUpdate = await editSourceInvoiceOrder(currentUser, payload);
  if (sourceUpdate) return sourceUpdate;

  const scope = await getHierarchyScope(currentUser);
  const ownerIds = Array.from(scope.ownerVisibleIds);
  const order = await db.order.findFirst({
    where: {
      id: orderId,
      ...buildOrderVisibilityWhere(ownerIds),
    },
  });
  if (!order) {
    throw notFound('订单不存在', { orderId });
  }

  const incomingOrderNoRaw = typeof payload.orderNo === 'string' ? payload.orderNo.trim() : order.orderNo;
  const incomingOrderNo = canonicalizeOrderNo(incomingOrderNoRaw);
  const incomingAmount = payload.amount !== undefined ? Number(payload.amount) : Number(order.amount);
  const requestedInvNo = typeof payload.invNo === 'string' ? payload.invNo.trim() : undefined;
  if (!incomingOrderNo) {
    throw badRequest('客户单号不能为空');
  }
  if (!Number.isFinite(incomingAmount) || incomingAmount < 0) {
    throw badRequest('金额必须为大于等于0的数字');
  }

  const incomingCustomerMark = typeof payload.customerMark === 'string' ? payload.customerMark.trim() : (order.customerMark || '');
  const incomingCustomerName = typeof payload.customerName === 'string' ? payload.customerName.trim() : (order.customerName || '');
  const incomingCustomerId = typeof payload.customerId === 'string' ? payload.customerId.trim() : (order.customerId || '');
  const incomingCustomerPhone = typeof payload.customerPhone === 'string' ? payload.customerPhone.trim() : (order.customerPhone || '');
  const incomingCustomerCity = typeof payload.customerCity === 'string' ? payload.customerCity.trim() : (order.customerCity || '');

  let customerData = {
    customerId: order.customerId,
    customerMark: order.customerMark,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    customerCity: order.customerCity,
    needsCustomerFix: order.needsCustomerFix,
  };

  if (incomingCustomerMark) {
    const resolved = await resolveCustomer({
      customerMark: incomingCustomerMark,
      customerName: incomingCustomerName || null,
      customerId: incomingCustomerId || null,
      customerOrderNo: incomingOrderNo,
      ownerIds,
    });
    customerData = {
      customerId: resolved.customerId,
      customerMark: resolved.customerMark,
      customerName: resolved.customerName,
      customerPhone: resolved.customerPhone ?? (incomingCustomerPhone || null),
      customerCity: resolved.customerCity ?? (incomingCustomerCity || null),
      needsCustomerFix: resolved.needsCustomerFix,
    };
  } else {
    customerData = {
      customerId: null,
      customerMark: null,
      customerName: incomingCustomerName || null,
      customerPhone: incomingCustomerPhone || null,
      customerCity: incomingCustomerCity || null,
      needsCustomerFix: true,
    };
  }

  const currentInvoice = requestedInvNo !== undefined && order.invoiceId
    ? await db.invoice.findFirst({
        where: {
          id: order.invoiceId,
          ...buildInvoiceVisibilityWhere(ownerIds),
        },
        select: { id: true, invNo: true },
      })
    : null;

  const updated = await runInTransaction(async (tx) => {
    const repriced = await resizePending(tx,currentUser,{id:orderId,orderNo:incomingOrderNo,
      customerId:customerData.customerId,invoiceId:order.invoiceId,invNo:requestedInvNo,amount:incomingAmount});
    if(repriced)return repriced;
    let nextInvoiceId = order.invoiceId;
    let nextInvNo: string | null = null;
    if (requestedInvNo !== undefined) {
      if (!requestedInvNo) {
        throw badRequest('账单号不能为空');
      }
      let targetInvoice = await tx.invoice.findFirst({
        where: { invNo: requestedInvNo },
        select: { id: true, invNo: true },
      });
      if (!targetInvoice) {
        targetInvoice = await tx.invoice.create({
          data: {
            invNo: requestedInvNo,
            createdBy: currentUser.id,
          },
          select: { id: true, invNo: true },
        });
      }
      await assertUnlinkedInvoice(tx, targetInvoice.id);
      const conflictingOrder = await tx.order.findFirst({
        where: {
          invoiceId: targetInvoice.id,
          id: { not: orderId },
          OR: [
            { orderNo: { equals: incomingOrderNo } },
            { aliases: { some: { aliasNo: normalizeOrderNo(incomingOrderNo) } } },
          ],
        },
        select: { id: true },
      });
      if (conflictingOrder) {
        throw badRequest('目标账单已存在相同ORDER');
      }
      nextInvoiceId = targetInvoice.id;
      nextInvNo = targetInvoice.invNo;
    }

    const updatedOrder = await tx.order.update({
      where: { id: orderId },
      data: {
        ...(nextInvoiceId ? { invoiceId: nextInvoiceId } : {}),
        orderNo: incomingOrderNo,
        tokens: serializeOrderTokens(incomingOrderNo),
        amount: incomingAmount,
        customerId: customerData.customerId,
        customerMark: customerData.customerMark,
        customerName: customerData.customerName,
        customerPhone: customerData.customerPhone,
        customerCity: customerData.customerCity,
        needsCustomerFix: customerData.needsCustomerFix,
      },
    });
    await syncOrderAliases(tx, orderId, incomingOrderNo);
    await tx.receipt.updateMany({
      where: { orderId },
      data: {
        orderNo: incomingOrderNo,
        ...(nextInvNo !== null ? { invNo: nextInvNo } : {}),
        customerId: customerData.customerId,
        customerMark: customerData.customerMark,
        customerName: customerData.customerName,
        customerPhone: customerData.customerPhone,
        customerCity: customerData.customerCity,
        needsCustomerFix: customerData.needsCustomerFix,
      },
    });
    const invoiceIdsToRefresh = Array.from(new Set([
      order.invoiceId || null,
      nextInvoiceId || null,
    ].filter((invoiceId): invoiceId is string => Boolean(invoiceId))));
    if (nextInvoiceId && order.invoiceId && nextInvoiceId !== order.invoiceId) {
      const remainingOrders = await tx.order.count({
        where: { invoiceId: order.invoiceId },
      });
      if (remainingOrders === 0) {
        await cancelSourceNotificationsInTransaction(tx, {
          invoiceId: order.invoiceId,
          actorId: currentUser.id,
          reason: 'SOURCE_DELETED',
        });
        await tx.invoice.delete({ where: { id: order.invoiceId } });
        const oldIndex = invoiceIdsToRefresh.indexOf(order.invoiceId);
        if (oldIndex >= 0) invoiceIdsToRefresh.splice(oldIndex, 1);
      }
    }
    await refreshOrderLinkedNotificationsInTransaction(tx, {
      orderIds: [orderId],
      invoiceIds: invoiceIdsToRefresh,
      actorId: currentUser.id,
    });
    return updatedOrder;
  });

  await updateOrderBalance(orderId);
  if (normalizeOrderNo(incomingOrderNo) !== normalizeOrderNo(order.orderNo)) {
    await rematchAllOrders(ownerIds, currentUser.id);
  }

  await recordAuditEvent({
    action: auditActions.ORDER_UPDATE,
    actorId: currentUser.id,
    targetType: auditTargetTypes.ORDER,
    targetId: orderId,
    metadata: {
      before: {
        invNo: currentInvoice?.invNo || null,
        orderNo: order.orderNo,
        amount: Number(order.amount),
      },
      after: {
        invNo: requestedInvNo !== undefined ? requestedInvNo : currentInvoice?.invNo || null,
        orderNo: incomingOrderNo,
        amount: incomingAmount,
      },
    },
  });
  return { data: updated, message: '订单已更新' };
}

export async function addInvoiceOrder(currentUser: CurrentUser, payload: {
  invoiceId: string;
  orderNo: string;
  amount: number;
  customerMark: string;
  customerName?: string;
  customerId?: string;
}) {
  const customerMark = typeof payload.customerMark === 'string' ? payload.customerMark.trim() : '';
  const customerName = typeof payload.customerName === 'string' ? payload.customerName.trim() : '';
  const customerId = typeof payload.customerId === 'string' ? payload.customerId.trim() : '';
  const incomingOrderNo = canonicalizeOrderNo(typeof payload.orderNo === 'string' ? payload.orderNo : '');
  const incomingAmount = Number(payload.amount);
  if (!payload.invoiceId || !incomingOrderNo || !Number.isFinite(incomingAmount) || incomingAmount <= 0 || !customerMark) {
    throw badRequest('缺少必要参数');
  }

  const scope = await getHierarchyScope(currentUser);
  const ownerIds = Array.from(scope.ownerVisibleIds);
  const visibleInvoice = await db.invoice.findFirst({
    where: {
      id: payload.invoiceId,
      ...buildInvoiceVisibilityWhere(ownerIds),
    },
    select: { id: true },
  });
  if (!visibleInvoice) {
    throw notFound('账单不存在或无权限修改', { invoiceId: payload.invoiceId });
  }

  const customerResolution = await resolveCustomer({
    customerMark,
    customerName: customerName || null,
    customerId: customerId || null,
    customerOrderNo: incomingOrderNo,
    ownerIds,
  });

  const existingOrderId = await findOrderIdByNoOrAlias(incomingOrderNo, buildOrderVisibilityWhere(ownerIds));
  const existingOrder = existingOrderId
    ? await db.order.findUnique({
        where: { id: existingOrderId },
        include: { invoice: true },
      })
    : null;

  if (existingOrder) {
    const updated = await runInTransaction(async (tx) => {
      await assertUnlinkedInvoice(tx, payload.invoiceId);
      await assertUnlinkedOrders(tx, [existingOrder.id]);
      const row = await tx.order.update({
        where: { id: existingOrder.id },
        data: {
          ...(normalizeOrderNo(existingOrder.orderNo) !== normalizeOrderNo(incomingOrderNo)
            ? {
                orderNo: incomingOrderNo,
                tokens: serializeOrderTokens(incomingOrderNo),
              }
            : {}),
          amount: { increment: incomingAmount },
          orderBalance: { increment: incomingAmount },
          customerId: customerResolution.customerId,
          customerMark: customerResolution.customerMark,
          customerName: customerResolution.customerName,
          customerPhone: customerResolution.customerPhone,
          customerCity: customerResolution.customerCity,
          needsCustomerFix: customerResolution.needsCustomerFix,
        },
      });
      await syncOrderAliases(tx, row.id, incomingOrderNo);
      await refreshOrderLinkedNotificationsInTransaction(tx, {
        orderIds: [row.id],
        invoiceIds: [row.invoiceId],
        actorId: currentUser.id,
      });
      return row;
    });
    await consolidateGroupedOrders({ invoiceIds: [updated.invoiceId] });
    await recordAuditEvent({
      action: auditActions.ORDER_ADD,
      actorId: currentUser.id,
      targetType: auditTargetTypes.ORDER,
      targetId: updated.id,
      metadata: {
        merged: true,
        addedAmount: incomingAmount,
        orderNo: incomingOrderNo,
      },
    });
    return { data: updated, merged: true, message: '订单已合并' };
  }

  const order = await runInTransaction(async (tx) => {
    await assertUnlinkedInvoice(tx, payload.invoiceId);
    const created = await tx.order.create({
      data: {
        invoiceId: payload.invoiceId,
        orderNo: incomingOrderNo,
        tokens: serializeOrderTokens(incomingOrderNo),
        amount: incomingAmount,
        orderBalance: incomingAmount,
        createdBy: currentUser.id,
        customerId: customerResolution.customerId,
        customerMark: customerResolution.customerMark,
        customerName: customerResolution.customerName,
        customerPhone: customerResolution.customerPhone,
        customerCity: customerResolution.customerCity,
        needsCustomerFix: customerResolution.needsCustomerFix,
      },
    });
    await syncOrderAliases(tx, created.id, incomingOrderNo);
    await refreshOrderLinkedNotificationsInTransaction(tx, {
      orderIds: [created.id],
      invoiceIds: [payload.invoiceId],
      actorId: currentUser.id,
    });
    return created;
  });
  await consolidateGroupedOrders({ invoiceIds: [payload.invoiceId] });
  await recordAuditEvent({
    action: auditActions.ORDER_ADD,
    actorId: currentUser.id,
    targetType: auditTargetTypes.ORDER,
    targetId: order.id,
    metadata: {
      merged: false,
      addedAmount: incomingAmount,
      orderNo: incomingOrderNo,
    },
  });
  return { data: order, merged: false, message: '订单已添加' };
}

type DeleteTarget = { invoiceId: string } | { orderId: string };

async function withDeleteAuthority<T>(user: CurrentUser, run: (tx: Tx) => Promise<T>) {
  if (user.role !== UserRole.ADMIN || ![1, 2].includes(user.level)) throw forbidden('只有一、二级管理员可以删除');
  return runInTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM User ORDER BY id LOCK IN SHARE MODE`;
    const actor = await tx.user.findUnique({ where: { id: user.id },
      select: { disabledAt: true, ledgerAccess: true, role: true, level: true, sessionVersion: true } });
    if (!actor?.ledgerAccess || actor.disabledAt || actor.role !== user.role || actor.level !== user.level ||
        actor.sessionVersion !== (user.sessionVersion ?? 0)) throw forbidden('账号权限已变化，请重新登录');
    return run(tx);
  });
}

async function prepareDeletion(tx: Tx, user: CurrentUser, target: DeleteTarget, revision?: string) {
  const orderId = 'orderId' in target ? target.orderId : undefined;
  if (orderId === '' || ('invoiceId' in target && !target.invoiceId)) throw badRequest('缺少删除目标');
  const invoiceId = 'invoiceId' in target ? target.invoiceId :
    (await tx.order.findFirst({ where: { id: target.orderId }, select: { invoiceId: true } }))?.invoiceId;
  if (!invoiceId) throw notFound('订单不存在');
  // Lock the parent first: a new line must not slip into a cascading delete.
  await tx.$queryRaw`SELECT id FROM Invoice WHERE id = ${invoiceId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM \`Order\` WHERE invoiceId = ${invoiceId} ORDER BY id FOR UPDATE`;
  const { ownerVisibleIds } = await getHierarchyScope(user, tx);
  const invoice = await tx.invoice.findFirst({
    where: { id: invoiceId },
    include: { orders: { orderBy: { id: 'asc' } } },
  });
  if (!invoice || !ownerVisibleIds.has(invoice.managedById ?? invoice.createdBy)) throw notFound('账单不存在');
  const orders = invoice.orders.filter(row => !orderId || row.id === orderId);
  if (orderId && !orders.length) throw notFound('订单不存在');
  if (orders.some(row => !ownerVisibleIds.has(row.managedById ?? row.createdBy ?? invoice.managedById ?? invoice.createdBy))) {
    throw forbidden('无权删除该账单或订单');
  }
  if (SYSTEM_POOL_INVOICE_NOS.has(invoice.invNo) || invoice.canceledAt || orders.some(row => row.canceledAt)) {
    throw conflict('系统池或已取消的记录不能删除');
  }
  await assertUnlinkedInvoice(tx, invoiceId);
  const ids = orders.map(row => row.id);
  if (ids.length) await assertUnlinkedOrders(tx, ids);
  if (revision !== undefined && revision !== invoiceRevision(invoice)) throw conflict('账单已变化，请刷新后重试');
  const plan = await planInvoiceReturns(tx, orders, [...ownerVisibleIds]);
  if (!plan) throw conflict('存在待签、冻结、在审、旧转款或归属不明的资金，请先核对', target);
  const returnRevision = invoicePayloadHash({ actor: user.id, target, revision: invoiceRevision(invoice), funds: plan.revision });
  return { invoice, invoiceId, orders, orderId, ids, plan, returnRevision };
}

export function previewInvoiceDeletion(user: CurrentUser, target: DeleteTarget, revision: string) {
  return withDeleteAuthority(user, async tx => {
    const { plan, returnRevision } = await prepareDeletion(tx, user, target, revision);
    return { returnRevision, ...plan.summary };
  });
}

export function deleteInvoiceOrder(user: CurrentUser, orderId: string, revision?: string, returnRevision?: string) {
  return deleteInvoiceTarget(user, { orderId }, revision, returnRevision);
}

export function deleteInvoiceRecord(user: CurrentUser, invoiceId: string, revision?: string, returnRevision?: string) {
  return deleteInvoiceTarget(user, { invoiceId }, revision, returnRevision);
}

function deleteInvoiceTarget(user: CurrentUser, target: DeleteTarget, revision?: string, confirmation?: string) {
  return withDeleteAuthority(user, async tx => {
    const commit = async () => {
      const { invoice, invoiceId, orders, orderId, ids, plan, returnRevision } = await prepareDeletion(tx, user, target, revision);
      if (confirmation ? (!revision || confirmation !== returnRevision) : plan.hasHistory) {
        throw conflict('资金或账单已变化，请重新预览退回金额', target);
      }
      const removeInvoice = !orderId || invoice.orders.length === 1;
      const touched = plan.hasHistory ? await applyInvoiceReturns(tx, orders, plan, user.id) : [];
      if (removeInvoice) await cancelSourceNotificationsInTransaction(tx, { invoiceId, actorId: user.id, reason: 'SOURCE_DELETED' });
      if (plan.retainHistory) {
        // Historical allocations have a restrictive FK. A removed line must not
        // collide with a later ORDER on the still-active invoice.
        const canceledAt = new Date();
        const data = { canceledAt, invNo: '__cancelled__' + returnRevision };
        const archive = removeInvoice ? await tx.invoice.update({ where: { id: invoiceId }, data })
          : await tx.invoice.create({ data: { ...data, createdBy: invoice.createdBy, managedById: invoice.managedById } });
        await tx.orderAlias.deleteMany({ where: { orderId: { in: ids } } });
        await tx.order.updateMany({ where: { id: { in: ids } }, data: {
          invoiceId: archive.id, canceledAt, amount: 0, orderBalance: 0, paymentAllocationMode: true,
        } });
      } else {
        if (orderId) await tx.order.delete({ where: { id: orderId } });
        if (removeInvoice) await tx.invoice.delete({ where: { id: invoiceId } });
      }
      if (touched.length) await refreshPendingPaymentNotifications(tx, touched, user.id);
      if (!removeInvoice) await refreshOrderLinkedNotificationsInTransaction(tx, { orderIds: [], invoiceIds: [invoiceId], actorId: user.id });
      await recordAuditEventInTransaction(tx, {
        action: orderId ? auditActions.ORDER_DELETE : auditActions.INVOICE_DELETE,
        actorId: user.id, targetType: orderId ? auditTargetTypes.ORDER : auditTargetTypes.INVOICE,
        targetId: orderId ?? invoiceId,
        metadata: { invoiceId, removeInvoice, orderCount: ids.length, ...(plan.hasHistory ? {
          returns: plan.audit, returnRevision, invNo: invoice.invNo,
          orders: orders.map(row => ({ id: row.id, orderNo: row.orderNo, amount: row.amount.toFixed(2) })),
        } : {}) },
      });
      return { message: orderId ? '订单已删除' : '账单已删除' };
    };
    return confirmation ? executeMutationIntent(tx, { actorId: user.id, kind: 'invoice.delete',
      requestId: confirmation, payload: { target, revision } }, commit) : commit();
  });
}
