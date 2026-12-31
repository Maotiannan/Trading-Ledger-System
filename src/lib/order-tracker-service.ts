import {customerAccessWhere} from './customer-scope';
import {
  ExternalCustomerMatchStatus,
  IntegrationConflictStatus,
  Prisma,
  ReceiptStatus,
  UserRole,
} from '@prisma/client';
import { db } from '@/lib/db';
import { recordAuditEvent, recordAuditEventInTransaction } from '@/lib/audit';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { apiErrorCodes, createApiError } from '@/lib/api-error';
import type { CurrentUser } from '@/lib/request-auth';
import { findOrderIdByNoOrAlias } from '@/lib/order-alias-db';
import { buildCompositeOrderLookupCandidates, normalizeOrderIdentifier } from '@/lib/order-name-kernel';
import {
  confirmedAtForNewOrder,
  confirmedAtForStatusUpdate,
} from '@/lib/order-tracker-confirmation';
import { buildOrderVisibilityWhere, managedOwnershipWhere } from '@/lib/resource-visibility';
import { getSystemSettingsWithDefaults } from '@/lib/system-settings';
import { serializeOrderTokens } from '@/lib/tokenizer';
import { runInTransaction } from '@/lib/transaction';
import { activeSettlements, businessBalance, rounding } from './settlement/balance';
import { computeOrderBalanceFromReceipts } from './order-balance';
import { paymentAllocationsSelect, receiptBalanceSelect } from './prepayments/balance-select';
import { SYSTEM_POOL_INVOICE_NOS } from './payment-type-classifier';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { MU_CONTRACT_PROVIDER } from '@/lib/integrations/mu-contract-constants';
import {
  manualAttachments, manualTrackerWhere, ORDER_TRACKER_ADMIN_DELETE_REASON, piSource, trackerCustodyWhere,
} from '@/lib/order-tracker-lifecycle';

const DEFAULT_ORDER_TRACKER_STATUS = 'In progress';
const DEFAULT_STATUS_OPTIONS = [DEFAULT_ORDER_TRACKER_STATUS, 'Confirmed', 'Canceled'];
const MAX_REMARK_LENGTH = 300;

type OrderTrackerPayload = {
  orderNo?: unknown;
  customerId?: unknown;
  status?: unknown;
  piStatus?: unknown;
  remark?: unknown;
  systemNote?: unknown;
};

function trimStr(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function asNumber(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toAuditTimestamp(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function badRequest(message: string, detail?: unknown): never {
  throw createApiError({ code: apiErrorCodes.BAD_REQUEST, status: 400, message, detail });
}

function forbidden(message = '无权限'): never {
  throw createApiError({ code: apiErrorCodes.FORBIDDEN, status: 403, message });
}

function conflict(message: string, detail?: unknown): never {
  throw createApiError({ code: apiErrorCodes.CONFLICT, status: 409, message, detail });
}

function notFound(message: string): never {
  throw createApiError({ code: apiErrorCodes.RESOURCE_NOT_FOUND, status: 404, message });
}

async function getStatusOptions(): Promise<string[]> {
  const settings = await getSystemSettingsWithDefaults(['ORDER_TRACKER_STATUS_OPTIONS']);
  const configured = settings.ORDER_TRACKER_STATUS_OPTIONS
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const merged = Array.from(new Set([DEFAULT_ORDER_TRACKER_STATUS, ...configured, ...DEFAULT_STATUS_OPTIONS]));
  return merged;
}

function normalizeTrackerOrderNo(value: string): string {
  return normalizeOrderIdentifier(value);
}

function isRoot(user: CurrentUser) {
  return user.role === UserRole.ADMIN && user.level === 1 && user.parentId === null;
}

function buildTrackerVisibilityWhere(
  ownerIds: string[], user: CurrentUser, attachments: ReadonlySet<string>,
): Prisma.OrderTrackerWhereInput {
  const customer = { ownerId: { in: ownerIds } };
  // PI v1 carries no employee identity. Without explicit custody a confirmed
  // customer is the only branch evidence; unknowns stay with the root admin.
  const implicitPi: Prisma.OrderTrackerWhereInput = isRoot(user)
    ? { externalSourceLinks: { some: piSource } }
    : { customer, needsCustomerFix: false,
        externalSourceLinks: { some: { ...piSource, customerMatchStatus: 'MATCHED' } } };
  const ordinaryFinance = [{ financeOrderId: null }, { financeOrder: { billingKey: '' } }];
  return {
    OR: [
      trackerCustodyWhere(ownerIds, attachments),
      { customer, ...manualTrackerWhere(attachments) },
      { managedById: null, id: { notIn: [...attachments] }, ...implicitPi },
    ],
    AND: [
      // A V3 order can have a different owner than the tracker or customer.
      { OR: [...ordinaryFinance, { financeOrder: managedOwnershipWhere(ownerIds) }] },
      { OR: [
        // Prisma emits LIKE for startsWith; the reserved underscores are literal.
        { NOT: { normalizedOrderNo: { startsWith: '\\_\\_billing\\_\\_:' } }, OR: ordinaryFinance },
        managedOwnershipWhere(ownerIds),
      ] },
    ],
  };
}

async function loadHierarchy(currentUser: CurrentUser) {
  return getHierarchyScope(currentUser);
}

function assertRemark(value: string): void {
  if (value.length > MAX_REMARK_LENGTH) {
    badRequest(`REMARK不能超过${MAX_REMARK_LENGTH}字符`, { maxLength: MAX_REMARK_LENGTH });
  }
}

function sanitizeStatus(value: unknown, options: string[], fallback = DEFAULT_ORDER_TRACKER_STATUS): string {
  const status = trimStr(value) || fallback;
  if (!options.includes(status)) {
    badRequest('ORDER状态无效', { status, options });
  }
  return status;
}

function serializeTracker(
  row: Record<string, unknown>,
  depositAmount: number,
  currentUser: CurrentUser,
  ownerIds: ReadonlySet<string>,
  attachments: ReadonlySet<string>,
  conflictingSourcePiIds: ReadonlySet<string>,
  settlement?: {balance:number; adjustment:number},
) {
  const externalSourceLinks = Array.isArray(row.externalSourceLinks)
    ? row.externalSourceLinks as Array<Record<string, unknown>>
    : [];
  const source = externalSourceLinks[0] || null;
  const { externalSourceLinks: _hiddenSourceLinks, ...publicRow } = row;
  const customer = row.customer && typeof row.customer === 'object'
    ? row.customer as { mark: string | null; ownerId: string }
    : null;
  const financeOrder = row.financeOrder && typeof row.financeOrder === 'object'
    ? row.financeOrder as Record<string, unknown>
    : null;
  const financeInvoice = financeOrder?.invoice && typeof financeOrder.invoice === 'object'
    ? financeOrder.invoice as Record<string, unknown>
    : null;
  const moved=financeOrder?.relocations as {customer:{mark:string}}[]|undefined;
  const isAutomatic = source && !(source.linkMode === 'MANUAL_ATTACHED' && attachments.has(String(row.id)));
  const custodian = row.managedById ?? (isAutomatic ? null : row.createdBy);
  const ownerId = custodian ?? (source?.customerMatchStatus === 'MATCHED' && !row.needsCustomerFix ? customer?.ownerId : null);
  const adminEditable = currentUser.role === UserRole.ADMIN;
  const canResolveSourceCustomer = adminEditable
    && (typeof custodian === 'string' ? ownerIds.has(custodian) : isRoot(currentUser))
    && (source?.customerMatchStatus === ExternalCustomerMatchStatus.UNMATCHED
      || source?.customerMatchStatus === ExternalCustomerMatchStatus.CONFLICT);
  return {
    ...publicRow,
    ...(financeOrder && settlement && {financeOrder: {...financeOrder,orderBalance:settlement.balance}, settlement}),
    ...(moved?.length?{relocationMarks:[...new Set(moved.map(m=>m.customer.mark))]}:{}),
    customerMark: customer ? customer.mark : row.customerMark,
    amount: asNumber(row.amount),
    orderBalance: settlement?.balance ?? asNumber(financeOrder?.billingKey||moved?.length ? financeOrder!.orderBalance : row.orderBalance),
    confirmedAt: row.confirmedAt instanceof Date ? row.confirmedAt : null,
    financeOrderNo: typeof financeOrder?.orderNo === 'string' ? financeOrder.orderNo : null,
    financeInvNo: typeof financeInvoice?.invNo === 'string' ? financeInvoice.invNo : null,
    depositAmount,
    piCreatedAt: source?.piCreatedAt instanceof Date ? source.piCreatedAt : null,
    piOfficialAmount: source?.officialAmount === null || source?.officialAmount === undefined
      ? null
      : asNumber(source.officialAmount),
    piCurrency: typeof source?.currency === 'string' ? source.currency : null,
    sourceState: source ? (source.active ? 'ACTIVE' : 'INACTIVE') : null,
    sourceMatchStatus: typeof source?.customerMatchStatus === 'string'
      ? source.customerMatchStatus
      : null,
    sourceConflict: typeof source?.externalId === 'string'
      ? conflictingSourcePiIds.has(source.externalId)
      : false,
    canResolveSourceCustomer,
    canDelete: adminEditable,
    canEdit: true,
    canEditAdminFields: adminEditable,
    isMine: ownerId === currentUser.id,
  };
}

function orderCandidates(orderNo: string | null | undefined): Set<string> {
  const candidates = buildCompositeOrderLookupCandidates(orderNo);
  return new Set([
    ...candidates.exactOrderNos.map(normalizeOrderIdentifier),
    ...candidates.normalizedOrderNos,
    normalizeOrderIdentifier(orderNo),
  ].filter(Boolean));
}

type TrackerCustomerSnapshot = {
  id: string;
  mark: string;
  orderName: string;
  phone: string | null;
  city: string | null;
};

type VisibleFinanceOrderSnapshot = {
  id: string;
  orderNo: string;
  customerId: string | null;
  customerMark: string | null;
  customerName: string | null;
  customerPhone: string | null;
  customerCity: string | null;
  customer: TrackerCustomerSnapshot | null;
};

function snapshotFromFinanceOrder(order: VisibleFinanceOrderSnapshot): TrackerCustomerSnapshot | null {
  if (order.customer?.id) {
    return {
      id: order.customer.id,
      mark: order.customer.mark,
      orderName: order.customer.orderName,
      phone: order.customer.phone,
      city: order.customer.city,
    };
  }
  if (!order.customerId) return null;
  return {
    id: order.customerId,
    mark: order.customerMark || '',
    orderName: order.customerName || '',
    phone: order.customerPhone || null,
    city: order.customerCity || null,
  };
}

async function findVisibleFinanceOrder(orderNo: string, ownerIds: string[]): Promise<VisibleFinanceOrderSnapshot | null> {
  const orderVisibilityWhere = buildOrderVisibilityWhere(ownerIds);
  const financeOrderId = await findOrderIdByNoOrAlias(orderNo, orderVisibilityWhere);
  if (!financeOrderId) return null;
  return db.order.findUnique({
    where: { id: financeOrderId },
    select: {
      id: true,
      orderNo: true,
      customerId: true,
      customerMark: true,
      customerName: true,
      customerPhone: true,
      customerCity: true,
      customer: {
        select: {
          id: true,
          mark: true,
          orderName: true,
          phone: true,
          city: true,
        },
      },
    },
  });
}

function matchesTrackerOrder(trackerCandidates: Set<string>, receipt: { orderNo?: string | null; order?: { orderNo?: string | null } | null }): boolean {
  const receiptCandidates = new Set([
    ...Array.from(orderCandidates(receipt.orderNo)),
    ...Array.from(orderCandidates(receipt.order?.orderNo)),
  ]);
  for (const candidate of receiptCandidates) {
    if (trackerCandidates.has(candidate)) return true;
  }
  return false;
}

async function calculateDepositAmounts(
  trackers: Array<{ id: string; orderNo: string }>,
  ownerIds: string[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>(trackers.map((row) => [row.id, 0]));
  if (trackers.length === 0) return result;

  const allExactOrderNos = Array.from(new Set(
    trackers.flatMap((row) => buildCompositeOrderLookupCandidates(row.orderNo).exactOrderNos),
  ));

  const receipts = await db.receipt.findMany({
    where: {
      AND: [
        {
          OR: [
            { isDeposit: true },
            { invNo: 'DEPOSIT_POOL' },
            { order: { invoice: { invNo: 'DEPOSIT_POOL' } } },
          ],
        },
        { status: { not: ReceiptStatus.SIGNING_PENDING } },
        { NOT: {order:{billingKey:{not:''}}} },
        {
          OR: [
            managedOwnershipWhere(ownerIds),
            { customer: { ownerId: { in: ownerIds } } },
            { order: managedOwnershipWhere(ownerIds) },
            { order: { customer: { ownerId: { in: ownerIds } } } },
          ],
        },
        allExactOrderNos.length > 0
          ? {
              OR: [
                { orderNo: { in: allExactOrderNos } },
                { order: { orderNo: { in: allExactOrderNos } } },
              ],
            }
          : {},
      ],
    },
    select: {
      orderNo: true,
      usd: true,
      status: true,
      order: {
        select: { orderNo: true },
      },
    },
  });

  for (const tracker of trackers) {
    const trackerCandidates = orderCandidates(tracker.orderNo);
    const amount = receipts.reduce((sum, receipt) => {
      if (!matchesTrackerOrder(trackerCandidates, receipt)) return sum;
      return sum + asNumber(receipt.usd);
    }, 0);
    result.set(tracker.id, amount);
  }
  return result;
}

export async function listOrderTrackers(
  currentUser: CurrentUser,
  filters: { search?: string | null; status?: string | null },
) {
  const scope = await loadHierarchy(currentUser);
  const ownerIds = Array.from(scope.ownerVisibleIds);
  const customers = await customerAccessWhere(currentUser);
  const statusOptions = await getStatusOptions();
  const search = trimStr(filters.search);
  const status = trimStr(filters.status);
  const attachments = await manualAttachments(db);
  const where: Prisma.OrderTrackerWhereInput = {
    AND: [
      { archivedAt: null },
      buildTrackerVisibilityWhere(ownerIds, currentUser, attachments),
      status ? { status } : {},
      search
        ? {
            OR: [
              { orderNo: { contains: search } },
              { customer: { mark: { contains: search } } },
              {financeOrder:{...buildOrderVisibilityWhere(ownerIds),relocations:{some:{revokedAt:null,customer:{...customers,OR:[{mark:{contains:search}},{name:{contains:search}}]}}}}},
              { customer: null, customerMark: { contains: search } },
              { customerName: { contains: search } },
              { customerPhone: { contains: search } },
              { remark: { contains: search } },
              { systemNote: { contains: search } },
            ],
          }
        : {},
    ],
  };

  const rows = await db.orderTracker.findMany({
    where,
    include: {
      creator: { select: { id: true, email: true, name: true, role: true } },
      updater: { select: { id: true, email: true, name: true, role: true } },
      customer: { select: { id: true, ownerId: true, mark: true, orderName: true, name: true, phone: true, city: true } },
      financeOrder: { select: { id: true, orderNo: true, billingKey:true,orderBalance:true,relocations:{where:{revokedAt:null,customer:customers,order:buildOrderVisibilityWhere(ownerIds)},select:{customer:{select:{mark:true}}}}, invoice: { select: { id: true, invNo: true } } } },
      externalSourceLinks: {
        where: { provider: MU_CONTRACT_PROVIDER },
        select: {
          externalId: true,
          linkMode: true,
          piCreatedAt: true,
          officialAmount: true,
          currency: true,
          active: true,
          customerMatchStatus: true,
        },
        take: 1,
      },
    },
    orderBy: [{ createdAt: 'desc' }],
  });

  const depositAmounts = await calculateDepositAmounts(
    rows.filter(row=>!row.financeOrder?.billingKey).map((row) => ({ id: row.id, orderNo: row.orderNo })),
    ownerIds,
  );

  const sourcePiIds = Array.from(new Set(rows.flatMap((row) => (
    (row.externalSourceLinks || []).map((source) => source.externalId)
  ))));
  const sourceConflicts = sourcePiIds.length > 0
    ? await db.integrationSyncConflict.findMany({
        where: {
          provider: MU_CONTRACT_PROVIDER,
          sourcePiId: { in: sourcePiIds },
          status: IntegrationConflictStatus.OPEN,
        },
        select: { sourcePiId: true },
      })
    : [];
  const conflictingSourcePiIds = new Set(sourceConflicts.map((row) => row.sourcePiId));

  // A tracker may be visible without access to its linked financial order.
  // Project balances only for stable, visible links, never by the displayed ORDER NO.
  const linked = [...new Set(rows.flatMap(row => row.financeOrder ? [row.financeOrder.id] : []))];
  const live = linked.length ? await db.order.findMany({
    where: { id:{in:linked}, AND: [buildOrderVisibilityWhere(ownerIds)],
      // A separately managed billing group without local payment evidence
      // keeps its posted balance. Its face value is not a replacement balance.
      OR: [{billingKey: ''}, {receipts:{some:{}}}, {paymentAllocations:{some:{state:'APPLIED'}}},
        {settlements:{some:{reversedAt:null}}}],
      invoice:{canceledAt:null, invNo:{notIn:[...SYSTEM_POOL_INVOICE_NOS]}} },
    select: {id:true, amount:true, settlements:activeSettlements, receipts:{select:receiptBalanceSelect},
      paymentAllocations:paymentAllocationsSelect},
  }) : [];
  const balances = new Map(live.map(o=>[o.id,{
    balance:businessBalance(o,computeOrderBalanceFromReceipts(o)).toNumber(),adjustment:rounding(o).toNumber(),
  }]));
  const data = rows.map((row) => {
    return serializeTracker(
      row as unknown as Record<string, unknown>,
      depositAmounts.get(row.id) || 0,
      currentUser,
      scope.ownerVisibleIds,
      attachments,
      conflictingSourcePiIds,
      row.financeOrder ? balances.get(row.financeOrder.id) : undefined,
    );
  });

  await recordAuditEvent({
    action: auditActions.ORDER_TRACKER_LIST_VIEW,
    actorId: currentUser.id,
    targetType: auditTargetTypes.ORDER_TRACKER,
    metadata: { count: data.length, search, status },
  });

  return {
    data,
    meta: { statusOptions, defaultStatus: DEFAULT_ORDER_TRACKER_STATUS },
    message: `Orders已加载，共 ${data.length} 条`,
  };
}

export async function listOrderTrackerCustomerOptions(currentUser: CurrentUser, filters: { search?: string | null }) {
  const search = trimStr(filters.search);
  const rows = await db.customer.findMany({
    where: {
      AND: [
        await customerAccessWhere(currentUser),
        search
          ? {
              OR: [
                { mark: { contains: search } },
                { orderName: { contains: search } },
                { name: { contains: search } },
                { companyName: { contains: search } },
                { phone: { contains: search } },
              ],
            }
          : {},
      ],
    },
    select: {
      id: true,
      mark: true,
      orderName: true,
      name: true,
      companyName: true,
      phone: true,
      city: true,
      ownerId: true,
    },
    orderBy: [{ mark: 'asc' }, { orderName: 'asc' }],
    take: 100,
  });

  await recordAuditEvent({
    action: auditActions.ORDER_TRACKER_CUSTOMER_OPTIONS_VIEW,
    actorId: currentUser.id,
    targetType: auditTargetTypes.CUSTOMER,
    metadata: { count: rows.length, search },
  });

  return {
    data: rows.map((row) => ({
      ...row,
      label: `${row.mark} / ${row.orderName} / ${row.companyName || row.name}`,
    })),
    message: `客户候选已加载，共 ${rows.length} 个`,
  };
}

export async function createOrderTracker(currentUser: CurrentUser, payload: OrderTrackerPayload) {
  const orderNo = trimStr(payload.orderNo);
  const customerId = trimStr(payload.customerId);
  if (!orderNo) badRequest('ORDER NO不能为空');

  const normalizedOrderNo = normalizeTrackerOrderNo(orderNo);
  if (!normalizedOrderNo) badRequest('ORDER NO无效');

  const existingTracker = await db.orderTracker.findFirst({
    where: { normalizedOrderNo },
    select: { id: true },
  });
  if (existingTracker) {
    conflict('该 ORDER NO 已存在于 Orders 页面', { orderNo });
  }

  const scope = await loadHierarchy(currentUser);
  const financeOwnerIds = Array.from(scope.ownerVisibleIds);
  const visibleFinanceOrder = await findVisibleFinanceOrder(orderNo, financeOwnerIds);
  const inferredCustomer = visibleFinanceOrder ? snapshotFromFinanceOrder(visibleFinanceOrder) : null;
  const customer = customerId
    ? await db.customer.findFirst({
        where: {
          AND: [
            { id: customerId },
            await customerAccessWhere(currentUser),
          ],
        },
        select: {
          id: true,
          mark: true,
          orderName: true,
          name: true,
          phone: true,
          city: true,
          ownerId: true,
        },
      })
    : inferredCustomer;
  if (!customer) {
    if (customerId) notFound('客户不存在或无权限');
    badRequest('CUSTOMER不能为空，且未能从可见财务订单自动匹配客户');
  }

  const statusOptions = await getStatusOptions();
  const status = sanitizeStatus(payload.status, statusOptions);
  const confirmedAt = confirmedAtForNewOrder(status);
  const remark = trimStr(payload.remark);
  assertRemark(remark);

  const data = await db.orderTracker.create({
    data: {
      orderNo,
      normalizedOrderNo,
      tokens: serializeOrderTokens(orderNo),
      amount: 0,
      orderBalance: 0,
      financeOrderId: visibleFinanceOrder?.id || null,
      createdBy: currentUser.id,
      customerId: customer.id,
      customerMark: customer.mark,
      customerName: customer.orderName,
      customerPhone: customer.phone,
      customerCity: customer.city,
      needsCustomerFix: false,
      status,
      confirmedAt,
      piStatus: false,
      remark: remark || null,
      systemNote: null,
    },
  });

  await recordAuditEvent({
    action: auditActions.ORDER_TRACKER_CREATE,
    actorId: currentUser.id,
    targetType: auditTargetTypes.ORDER_TRACKER,
    targetId: data.id,
    metadata: {
      orderNo,
      customerId: customer.id,
      status,
      confirmedAt: toAuditTimestamp(confirmedAt),
    },
  });

  return { data, message: 'Order已创建' };
}

export async function resolveSynchronizedOrderCustomer(
  currentUser: CurrentUser,
  idInput: unknown,
  customerIdInput: unknown,
) {
  if (currentUser.role !== UserRole.ADMIN) {
    forbidden('只有ADMIN可直接解决同步订单的客户匹配');
  }
  const id = trimStr(idInput);
  const customerId = trimStr(customerIdInput);
  if (!id || !customerId) badRequest('ORDER ID和CUSTOMER不能为空');
  return runInTransaction(async (tx) => {
    const scope = await getHierarchyScope(currentUser, tx);
    const ownerIds = [...scope.ownerVisibleIds];
    const attachments = await manualAttachments(tx, id);
    const access = buildTrackerVisibilityWhere(ownerIds, currentUser, attachments);
    const conditions = isRoot(currentUser) ? [access] : [access, trackerCustodyWhere(ownerIds, attachments)];
    const target = await tx.orderTracker.findUnique({
      where: { id, AND: conditions },
      include: {
        externalSourceLinks: {
          where: { provider: MU_CONTRACT_PROVIDER },
          select: {
            id: true,
            externalId: true,
            customerMatchStatus: true,
            active: true,
          },
        },
      },
    });
    if (!target) forbidden('无权修改此订单');
    if (target.archivedAt) notFound('Order不存在');
    const sourceLink = target.externalSourceLinks[0];
    if (!sourceLink || sourceLink.customerMatchStatus === ExternalCustomerMatchStatus.MATCHED) {
      conflict('只有待匹配或匹配冲突的同步Order可直接选择客户');
    }

    const customer = await tx.customer.findFirst({
      where: {
        AND: [
          { id: customerId },
          await customerAccessWhere(currentUser, tx),
        ],
      },
      select: {
        id: true,
        mark: true,
        orderName: true,
        phone: true,
        city: true,
      },
    });
    if (!customer) notFound('客户不存在');

    const before = {
      customerId: target.customerId,
      customerMark: target.customerMark,
      customerName: target.customerName,
      customerPhone: target.customerPhone,
      customerCity: target.customerCity,
      needsCustomerFix: target.needsCustomerFix,
      customerMatchStatus: sourceLink.customerMatchStatus,
    };
    const after = {
      customerId: customer.id,
      customerMark: customer.mark,
      customerName: customer.orderName,
      customerPhone: customer.phone,
      customerCity: customer.city,
      needsCustomerFix: false,
      customerMatchStatus: ExternalCustomerMatchStatus.MATCHED,
    };
    const editedAt = new Date();
    const updated = await tx.orderTracker.update({
      where: { id, archivedAt: null, AND: conditions },
      data: {
        customerId: customer.id,
        customerMark: customer.mark,
        customerName: customer.orderName,
        customerPhone: customer.phone,
        customerCity: customer.city,
        needsCustomerFix: false,
        updatedBy: currentUser.id,
      },
    });
    await tx.externalOrderSourceLink.update({
      where: { id: sourceLink.id, orderTrackerId: id, customerMatchStatus: sourceLink.customerMatchStatus },
      data: {
        customerMatchStatus: ExternalCustomerMatchStatus.MATCHED,
        humanEditedAt: editedAt,
        humanEditedBy: currentUser.id,
      },
    });
    await tx.integrationSyncConflict.updateMany({
      where: {
        provider: MU_CONTRACT_PROVIDER,
        sourcePiId: sourceLink.externalId,
        type: 'CUSTOMER_MATCH_CONFLICT',
        status: IntegrationConflictStatus.OPEN,
      },
      data: {
        status: IntegrationConflictStatus.RESOLVED,
        resolutionNote: 'Customer selected directly by administrator',
        resolvedAt: editedAt,
        resolvedBy: currentUser.id,
      },
    });
    await tx.auditLog.create({
      data: {
        action: auditActions.ORDER_TRACKER_SOURCE_CUSTOMER_RESOLVE,
        actorId: currentUser.id,
        targetType: auditTargetTypes.ORDER_TRACKER,
        targetId: id,
        metadata: {
          sourcePiId: sourceLink.externalId,
          before,
          after,
        },
        createdAt: editedAt,
      },
    });

    return { data: updated, message: '同步Order客户已解决' };
  });
}

export async function updateOrderTracker(currentUser: CurrentUser, idInput: unknown, payload: OrderTrackerPayload) {
  const id = trimStr(idInput);
  if (!id) badRequest('ORDER ID不能为空');

  const scope = await loadHierarchy(currentUser);
  const access = buildTrackerVisibilityWhere([...scope.ownerVisibleIds], currentUser, await manualAttachments(db, id));
  const target = await db.orderTracker.findUnique({
    where: { id, AND: access },
    select: { status: true, archivedAt: true, confirmedAt: true },
  });
  if (!target) forbidden();
  if (target.archivedAt) notFound('Order不存在');

  const statusOptions = await getStatusOptions();
  const data: Prisma.OrderTrackerUncheckedUpdateInput = {
    updatedBy: currentUser.id,
  };
  let statusTransitionMetadata: Record<string, unknown> | null = null;

  if (payload.status !== undefined || payload.remark !== undefined) {
    if (payload.status !== undefined) {
      const nextStatus = sanitizeStatus(payload.status, statusOptions, target.status);
      data.status = nextStatus;
      const confirmedAtUpdate = confirmedAtForStatusUpdate({
        currentStatus: target.status,
        nextStatus,
      });
      if (confirmedAtUpdate !== undefined) {
        data.confirmedAt = confirmedAtUpdate;
      }
      if (nextStatus !== target.status) {
        statusTransitionMetadata = {
          statusBefore: target.status,
          statusAfter: nextStatus,
          confirmedAtBefore: toAuditTimestamp(target.confirmedAt),
          confirmedAtAfter: confirmedAtUpdate === undefined
            ? toAuditTimestamp(target.confirmedAt)
            : toAuditTimestamp(confirmedAtUpdate),
        };
      }
    }
    if (payload.remark !== undefined) {
      const remark = trimStr(payload.remark);
      assertRemark(remark);
      data.remark = remark || null;
    }
  }

  if (payload.piStatus !== undefined || payload.systemNote !== undefined) {
    if (currentUser.role !== UserRole.ADMIN) forbidden('只有上级ADMIN可修改PI STATUS和SYSTEM NOTED');
    if (payload.piStatus !== undefined) {
      if (typeof payload.piStatus !== 'boolean') badRequest('PI STATUS must be a boolean');
      data.piStatus = payload.piStatus;
    }
    if (payload.systemNote !== undefined) {
      data.systemNote = trimStr(payload.systemNote) || null;
    }
  }

  const dataKeys = Object.keys(data).filter((key) => key !== 'updatedBy');
  if (dataKeys.length === 0) {
    badRequest('没有可更新的内容');
  }

  const humanEditedAt = new Date();
  const updated = await runInTransaction(async (tx) => {
    const row = await tx.orderTracker.update({
      where: { id, archivedAt: null, AND: access },
      data,
    });
    await tx.externalOrderSourceLink.updateMany({
      where: { orderTrackerId: id },
      data: {
        humanEditedAt,
        humanEditedBy: currentUser.id,
      },
    });
    return row;
  });

  await recordAuditEvent({
    action: auditActions.ORDER_TRACKER_UPDATE,
    actorId: currentUser.id,
    targetType: auditTargetTypes.ORDER_TRACKER,
    targetId: id,
    metadata: {
      fields: dataKeys,
      ...(statusTransitionMetadata || {}),
    },
  });

  return { data: updated, message: 'Order已更新' };
}

export async function deleteOrderTracker(currentUser: CurrentUser, idInput: unknown) {
  if (currentUser.role !== UserRole.ADMIN) forbidden();
  const id = trimStr(idInput);
  if (!id) badRequest('ORDER ID不能为空');
  return runInTransaction(async (tx) => {
    const scope = await getHierarchyScope(currentUser, tx);
    const access = buildTrackerVisibilityWhere([...scope.ownerVisibleIds], currentUser, await manualAttachments(tx, id));
    const target = await tx.orderTracker.findFirst({
      where: { AND: [{ id }, access] },
    });
    if (!target) notFound('Order不存在');
    if (target.archivedAt) return { data: { id }, message: 'Order deleted' };

    const archivedAt = new Date();
    const archiveData = {
      archivedAt,
      archiveReason: ORDER_TRACKER_ADMIN_DELETE_REASON,
      normalizedOrderNo: `__archived__:admin:${id}`,
      updatedBy: currentUser.id,
    };
    const changed = await tx.orderTracker.updateMany({
      where: { id, archivedAt: null, AND: access },
      data: archiveData,
    });
    if (changed.count === 0) return { data: { id }, message: 'Order deleted' };

    await tx.externalOrderSourceLink.updateMany({
      where: { orderTrackerId: id },
      data: { humanEditedAt: archivedAt, humanEditedBy: currentUser.id },
    });
    await recordAuditEventInTransaction(tx, {
      action: auditActions.ORDER_TRACKER_DELETE,
      actorId: currentUser.id,
      targetType: auditTargetTypes.ORDER_TRACKER,
      targetId: id,
      metadata: {
        before: JSON.parse(JSON.stringify(target)),
        after: { ...archiveData, archivedAt: archivedAt.toISOString() },
      },
    });
    return { data: { id }, message: 'Order deleted' };
  });
}
