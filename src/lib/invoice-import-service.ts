import { db } from '@/lib/db';
import { createApiError } from '@/lib/api-error';
import { recordAuditEvent } from '@/lib/audit';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { type SystemPoolMigrationAudit } from '@/lib/invoice-system-pool-reconciliation';
import { saveInvoiceWithOrders } from '@/lib/invoice-write';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { canonicalizeOrderNo, normalizeOrderNo, splitCompositeOrderNo } from '@/lib/order-alias';
import { findOrderIdByNoOrAlias } from '@/lib/order-alias-db';
import { customerAccessWhere } from '@/lib/customer-scope';
import { extractOrderNamePrefix, normalizeOrderIdentifier } from '@/lib/order-name-kernel';
import { SYSTEM_POOL_INVOICE_NOS } from '@/lib/payment-type-classifier';
import type { CurrentUser } from '@/lib/request-auth';
import { buildOrderVisibilityWhere } from '@/lib/resource-visibility';

export function parseDateInput(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return undefined;
  return date;
}

export type InvoiceImportInputRow = {
  rowNo: number;
  invNo: string;
  shipDateRaw: string;
  releaseDateRaw: string;
  orderNo: string;
  amountRaw: string;
  customerMark: string;
  customerName: string;
  customerId: string;
};

export type InvoiceImportIssueRow = {
  rowNo: number;
  invNo: string;
  shipDate: string;
  releaseDate: string;
  orderNo: string;
  amount: string;
  customerMark: string;
  customerName: string;
  customerId: string;
  reason: string;
};

export type InvoiceImportRowResult = {
  rowNo: number;
  invNo: string;
  shipDate: string;
  releaseDate: string;
  orderNo: string;
  amount: string;
  customerMark: string;
  customerName: string;
  customerId: string;
  status: 'SUCCESS' | 'FAILED';
  reason: string;
};

export type InvoiceImportProcessResult = {
  success: boolean;
  status: number;
  message: string;
  details: string[];
  issueRows: InvoiceImportIssueRow[];
  importedOrderNos: string[];
  rowResults: InvoiceImportRowResult[];
};

function toInvoiceIssueRow(row: InvoiceImportInputRow, reason: string): InvoiceImportIssueRow {
  return {
    rowNo: row.rowNo,
    invNo: row.invNo,
    shipDate: row.shipDateRaw,
    releaseDate: row.releaseDateRaw,
    orderNo: row.orderNo,
    amount: row.amountRaw,
    customerMark: row.customerMark,
    customerName: row.customerName,
    customerId: row.customerId,
    reason,
  };
}

function toInvoiceRowResult(
  row: InvoiceImportInputRow,
  status: 'SUCCESS' | 'FAILED',
  reason: string
): InvoiceImportRowResult {
  return {
    rowNo: row.rowNo,
    invNo: row.invNo,
    shipDate: row.shipDateRaw,
    releaseDate: row.releaseDateRaw,
    orderNo: row.orderNo,
    amount: row.amountRaw,
    customerMark: row.customerMark,
    customerName: row.customerName,
    customerId: row.customerId,
    status,
    reason,
  };
}

export async function processInvoiceImportRows(
  rows: InvoiceImportInputRow[],
  currentUser: Pick<CurrentUser, 'id' | 'role'>
): Promise<InvoiceImportProcessResult> {
  const scope = await getHierarchyScope(currentUser as CurrentUser);
  const ownerIds = Array.from(scope.ownerVisibleIds);
  const orderVisibilityWhere = buildOrderVisibilityWhere(ownerIds);
  const customerVisibilityWhere = await customerAccessWhere(currentUser as CurrentUser);

  const visibleOrders = await db.order.findMany({
    where: orderVisibilityWhere,
    select: {
      id: true,
      orderNo: true,
      customerId: true,
      customerMark: true,
      customerName: true,
      invoice: { select: { invNo: true } },
    },
  });
  const orderById = new Map(visibleOrders.map((row) => [row.id, row]));
  const visibleCustomerOrderNames = await db.customerOrderName.findMany({
    where: { customer: customerVisibilityWhere },
    select: {
      orderName: true,
      normalizedOrderName: true,
      customer: {
        select: { id: true, mark: true, orderName: true },
      },
    },
  });
  const customerByOrderNameMap = new Map<string, Array<{ id: string; mark: string; orderName: string }>>();
  for (const aliasRow of visibleCustomerOrderNames) {
    const key = aliasRow.normalizedOrderName || normalizeOrderIdentifier(aliasRow.orderName);
    if (!key) continue;
    if (!customerByOrderNameMap.has(key)) customerByOrderNameMap.set(key, []);
    customerByOrderNameMap.get(key)!.push({
      id: aliasRow.customer.id,
      mark: aliasRow.customer.mark,
      orderName: aliasRow.orderName,
    });
  }
  const inferCache = new Map<string, { matched: boolean; customerMark?: string; customerName?: string; customerId?: string; reason?: string }>();
  const importedOrderNos = new Set<string>();
  const batchOrderSet = new Set<string>();

  const grouped = new Map<string, {
    shipDate: Date | null | undefined;
    releaseDate: Date | null | undefined;
    rows: Array<{ orderNo: string; amount: number; customerMark: string; customerName?: string; customerId?: string }>;
    sourceRows: InvoiceImportInputRow[];
  }>();
  const issueRows: InvoiceImportIssueRow[] = [];
  const rowResults: InvoiceImportRowResult[] = [];
  const successMessages: string[] = [];

  const inferCustomerBySingleOrderNo = async (singleOrderNo: string) => {
    const cacheKey = normalizeOrderIdentifier(singleOrderNo);
    if (!inferCache.has(cacheKey)) {
      const inferResult: { matched: boolean; customerMark?: string; customerName?: string; customerId?: string; reason?: string } = { matched: false };
      const matchedOrderId = await findOrderIdByNoOrAlias(singleOrderNo, orderVisibilityWhere);
      if (matchedOrderId) {
        const matchedOrder = orderById.get(matchedOrderId);
        if (matchedOrder?.customerMark) {
          inferResult.matched = true;
          inferResult.customerMark = matchedOrder.customerMark;
          inferResult.customerName = matchedOrder.customerName || '';
          inferResult.customerId = matchedOrder.customerId || '';
        }
      }

      if (!inferResult.matched) {
        const orderName = extractOrderNamePrefix(singleOrderNo);
        if (!orderName) {
          inferResult.reason = '应该含‘-’的ORDER格式';
        } else {
          const key = normalizeOrderIdentifier(orderName);
          const matchedCustomers = customerByOrderNameMap.get(key) || [];
          if (matchedCustomers.length === 1) {
            const selected = matchedCustomers[0];
            inferResult.matched = true;
            inferResult.customerMark = selected.mark;
            inferResult.customerName = selected.orderName || '';
            inferResult.customerId = selected.id;
          } else if (matchedCustomers.length > 1) {
            inferResult.reason = '同一ORDER_NAME命中多客户';
          } else {
            inferResult.reason = '客户库无匹配';
          }
        }
      }
      inferCache.set(cacheKey, inferResult);
    }
    return inferCache.get(cacheKey)!;
  };

  for (const input of rows) {
    const invNo = String(input.invNo || '').trim();
    const shipDateRaw = String(input.shipDateRaw || '').trim();
    const releaseDateRaw = String(input.releaseDateRaw || '').trim();
    const rawOrderNo = String(input.orderNo || '').trim();
    const amountRaw = String(input.amountRaw || '').trim();
    let customerMark = String(input.customerMark || '').trim();
    let customerName = String(input.customerName || '').trim();
    let customerId = String(input.customerId || '').trim();

    if (!invNo && !rawOrderNo && !amountRaw && !customerMark && !shipDateRaw && !releaseDateRaw) continue;
    const orderNo = canonicalizeOrderNo(rawOrderNo);

    const rowErrors: string[] = [];
    const amount = Number(amountRaw);
    const shipDate = shipDateRaw ? parseDateInput(shipDateRaw) : undefined;
    const releaseDate = releaseDateRaw ? parseDateInput(releaseDateRaw) : undefined;
    if (!invNo) rowErrors.push('INV_NO 不能为空');
    if (!orderNo) rowErrors.push('ORDER_NO 不能为空');
    if (!Number.isFinite(amount) || amount <= 0) rowErrors.push('AMOUNT 必须大于0');
    if (shipDateRaw && shipDate === undefined) rowErrors.push('SHIP_DATE 格式错误，应为 YYYY-MM-DD');
    if (releaseDateRaw && releaseDate === undefined) rowErrors.push('RELEASE_DATE 格式错误，应为 YYYY-MM-DD');

    if (orderNo && rowErrors.length === 0) {
      const duplicateKey = normalizeOrderNo(orderNo);
      if (batchOrderSet.has(duplicateKey)) {
        rowErrors.push(`ORDER_NO=${orderNo} 此条已存在（本次上传内重复）`);
      } else {
        const existingOrderId = await findOrderIdByNoOrAlias(orderNo, orderVisibilityWhere);
        if (existingOrderId) {
          const existingOrder = orderById.get(existingOrderId);
          if (!existingOrder || !SYSTEM_POOL_INVOICE_NOS.has(existingOrder.invoice.invNo)) {
            rowErrors.push(`ORDER_NO=${orderNo} 此条已存在`);
          } else {
            batchOrderSet.add(duplicateKey);
          }
        } else {
          batchOrderSet.add(duplicateKey);
        }
      }
    }

    if (!customerMark && orderNo) {
      const parts = splitCompositeOrderNo(orderNo);
      if (parts.length > 1) {
        const inferredMarks: Array<{ customerMark: string; customerName: string; customerId: string }> = [];
        for (const part of parts) {
          const inferred = await inferCustomerBySingleOrderNo(part);
          if (!inferred.matched || !inferred.customerMark) {
            rowErrors.push(`CUSTOMER_MARK 为空且无法自动匹配：子单号 ${part} ${inferred.reason || '未知原因'}`);
            break;
          }
          inferredMarks.push({
            customerMark: inferred.customerMark,
            customerName: inferred.customerName || '',
            customerId: inferred.customerId || '',
          });
        }
        if (rowErrors.length === 0) {
          const uniqMarkMap = new Map<string, { customerMark: string; customerName: string; customerId: string }>();
          for (const inferred of inferredMarks) {
            const markKey = inferred.customerMark.toLowerCase();
            if (!uniqMarkMap.has(markKey)) uniqMarkMap.set(markKey, inferred);
          }
          if (uniqMarkMap.size !== 1) {
            rowErrors.push('这条非同客户单号');
          } else {
            const selected = Array.from(uniqMarkMap.values())[0];
            customerMark = selected.customerMark;
            if (!customerName && selected.customerName) customerName = selected.customerName;
            if (!customerId && selected.customerId) customerId = selected.customerId;
          }
        }
      } else {
        const inferred = await inferCustomerBySingleOrderNo(orderNo);
        if (inferred.matched && inferred.customerMark) {
          customerMark = inferred.customerMark;
          if (!customerName && inferred.customerName) customerName = inferred.customerName;
          if (!customerId && inferred.customerId) customerId = inferred.customerId;
        } else {
          rowErrors.push(`CUSTOMER_MARK 为空且无法自动匹配：${inferred.reason || '未知原因'}`);
        }
      }
    }

    if (rowErrors.length > 0) {
      const failedRow = {
        ...input,
        invNo,
        shipDateRaw,
        releaseDateRaw,
        orderNo,
        amountRaw,
        customerMark,
        customerName,
        customerId,
      };
      const reason = rowErrors.join('；');
      issueRows.push(toInvoiceIssueRow(failedRow, reason));
      rowResults.push(toInvoiceRowResult(failedRow, 'FAILED', reason));
      continue;
    }

    if (!grouped.has(invNo)) {
      grouped.set(invNo, {
        shipDate,
        releaseDate,
        rows: [],
        sourceRows: [],
      });
    }
    const bucket = grouped.get(invNo)!;
    if (shipDate !== undefined) bucket.shipDate = shipDate;
    if (releaseDate !== undefined) bucket.releaseDate = releaseDate;
    bucket.rows.push({
      orderNo,
      amount,
      customerMark,
      customerName: customerName || undefined,
      customerId: customerId || undefined,
    });
    bucket.sourceRows.push({
      ...input,
      invNo,
      shipDateRaw,
      releaseDateRaw,
      orderNo,
      amountRaw,
      customerMark,
      customerName,
      customerId,
    });
  }

  if (grouped.size === 0) {
    return {
      success: false,
      status: 400,
      message: '没有可导入的数据行',
      details: issueRows.map((row) => `第${row.rowNo}行 ${row.reason}`),
      issueRows,
      importedOrderNos: [],
      rowResults: rowResults.sort((a, b) => a.rowNo - b.rowNo),
    };
  }

  let successCount = 0;
  const systemPoolMigrations: SystemPoolMigrationAudit[] = [];
  for (const [invNo, group] of grouped.entries()) {
    const saved = await saveInvoiceWithOrders({
      invNo,
      orders: group.rows,
      createdBy: currentUser.id,
      operationSource: 'BULK_IMPORT',
      shipDate: group.shipDate,
      releaseDate: group.releaseDate,
      currentUser: currentUser as CurrentUser,
    });
    if (!saved.ok) {
      for (const row of group.sourceRows) {
        const reason = `INV_NO=${invNo} 导入失败：${saved.error}`;
        issueRows.push(toInvoiceIssueRow(row, reason));
        rowResults.push(toInvoiceRowResult(row, 'FAILED', reason));
      }
      continue;
    }
    successCount++;
    systemPoolMigrations.push(...(saved.poolMigrations ?? []));
    for (const row of group.rows) importedOrderNos.add(row.orderNo);
    for (const row of group.sourceRows) {
      rowResults.push(toInvoiceRowResult(row, 'SUCCESS', ''));
    }
    successMessages.push(`${invNo}: ${saved.message}`);
  }

  if (successCount === 0) {
    return {
      success: false,
      status: 400,
      message: '导入失败：没有成功导入的账单',
      details: issueRows.map((row) => `第${row.rowNo}行 ${row.reason}`),
      issueRows,
      importedOrderNos: [],
      rowResults: rowResults.sort((a, b) => a.rowNo - b.rowNo),
    };
  }

  await recordAuditEvent({
    action: auditActions.INVOICE_IMPORT,
    actorId: currentUser.id,
    targetType: auditTargetTypes.INVOICE,
    metadata: {
      successCount,
      failedRows: issueRows.length,
      importedOrderNos: Array.from(importedOrderNos),
      systemPoolMigrations,
    },
  });

  return {
    success: true,
    status: 200,
    message: `导入完成：成功 ${successCount} 个账单，失败 ${issueRows.length} 行`,
    details: issueRows.length > 0
      ? issueRows.map((row) => `第${row.rowNo}行 ${row.reason}`)
      : successMessages,
    issueRows,
    importedOrderNos: Array.from(importedOrderNos),
    rowResults: rowResults.sort((a, b) => a.rowNo - b.rowNo),
  };
}

export async function createInvoiceRecord(currentUser: CurrentUser, input: {
  invNo: string;
  orders: Array<{ orderNo: string; amount: number; customerMark: string; customerName?: string | null; customerId?: string | null }>;
  shipDate?: Date | null;
  releaseDate?: Date | null;
}) {
  const saved = await saveInvoiceWithOrders({
    invNo: String(input.invNo || ''),
    orders: Array.isArray(input.orders) ? input.orders : [],
    createdBy: currentUser.id,
    operationSource: 'INVOICE_WRITE',
    shipDate: input.shipDate,
    releaseDate: input.releaseDate,
    currentUser,
  });
  if (!saved.ok) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: saved.status,
      message: saved.error,
      detail: { invNo: input.invNo },
    });
  }
  await recordAuditEvent({
    action: auditActions.INVOICE_CREATE,
    actorId: currentUser.id,
    targetType: auditTargetTypes.INVOICE,
    targetId: saved.data?.id,
    metadata: {
      invNo: input.invNo,
      orderCount: input.orders.length,
      systemPoolMigrations: saved.poolMigrations ?? [],
    },
  });
  return { data: saved.data, message: saved.message };
}
