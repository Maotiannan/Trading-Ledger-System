import { customerAccessWhere } from '@/lib/customer-scope';
import { DetailEditRequestStatus, DetailStatus, DeletionStatus, ReceiptEditRequestStatus, SwiftEditRequestStatus } from '@prisma/client';
import { db } from '@/lib/db';
import { refreshSourceInvoiceDateRows } from '@/lib/integrations/mucont-invoice-metadata';
import { activeBusinessInvoiceWhere } from '@/lib/outstanding-invoice-scope';
import {
  buildDashboardOutstandingSnapshot,
  dashboardOutstandingInvoiceSelect,
  type DashboardCustomerOutstanding,
  type DashboardReleasedInvoice,
} from '@/lib/dashboard-customer-outstanding';
import { compareStoredOrderBalance, effectiveReceiptAmount } from '@/lib/order-balance';
import { receiptTransferAmountSelect } from '@/lib/prepayments/balance-select';
import { addMoney } from '@/lib/money';
import { logger } from '@/lib/logger';
import { relocationInbox } from '@/lib/relocation/service';
import type { CurrentUser } from '@/lib/request-auth';
import {
  buildDetailVisibilityWhere,
  buildInvoiceVisibilityWhere,
  buildOrderVisibilityWhere,
  buildReceiptVisibilityWhere,
  buildSwiftVisibilityWhere,
  getOwnerVisibleIds,
} from '@/lib/resource-visibility';

export type DashboardSummary = {
  invoiceCount: number;
  unpaidTotal: number;
  pendingReceipts: number;
  pendingReceiptsAmount: number;
  waitingSwift: number;
  pendingDeletion: number;
  pendingRelocations: number;
  recentReceipts: Array<{
    id: string;
    orderNo: string | null;
    receiptNo: string | null;
    usd: number;
    status: string;
  }>;
  recentDetails: Array<{
    id: string;
    itemCount: number;
    totalAmount: number;
    status: string;
  }>;
  releasedInvoices: DashboardReleasedInvoice[];
  customerOutstanding: DashboardCustomerOutstanding[];
  sourceDatesStale: boolean;
  outstandingTotals: { released: number; inTransit: number };
};

export async function getDashboardSummary(currentUser: CurrentUser): Promise<DashboardSummary> {
  const ownerIds = await getOwnerVisibleIds(currentUser);
  const invoiceWhere = {
    ...buildInvoiceVisibilityWhere(ownerIds),
    ...activeBusinessInvoiceWhere,
  };
  const receiptWhere = buildReceiptVisibilityWhere(ownerIds);
  const detailWhere = buildDetailVisibilityWhere(ownerIds);
  const orderWhere = buildOrderVisibilityWhere(ownerIds);
  // Pending edits in the inbox are for descendants, not ancestors or the manager themself.
  const requestedBy = currentUser.role === 'ADMIN'
    ? { in: ownerIds.filter(id => id !== currentUser.id) }
    : currentUser.id;

  const [
    invoiceCount,
    visibleInvoices,
    pendingReceiptRows,
    waitingSwift,
    recentReceipts,
    recentDetails,
    pendingDeletionRequests,
    pendingReceiptEditRequests,
    pendingDetailEditRequests,
    pendingSwiftEditRequests,
    pendingRelocations,
  ] = await Promise.all([
    db.invoice.count({ where: invoiceWhere }),
    db.invoice.findMany({
      where: invoiceWhere,
      select: dashboardOutstandingInvoiceSelect(orderWhere),
    }),
    db.receipt.findMany({
      where: {
        ...receiptWhere,
        status: 'SR_Received',
      },
      select: { usd: true, status: true, ...receiptTransferAmountSelect },
    }),
    db.detail.count({
      where: {
        ...detailWhere,
        status: DetailStatus.Waiting_SWIFT,
      },
    }),
    db.receipt.findMany({
      where: receiptWhere,
      take: 5,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        orderNo: true,
        receiptNo: true,
        usd: true,
        status: true,
      },
    }),
    db.detail.findMany({
      where: detailWhere,
      take: 5,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        totalAmount: true,
        status: true,
        _count: { select: { items: true } },
      },
    }),
    db.deletionRequest.count({ where: {
      status: DeletionStatus.PENDING,
      ...(currentUser.role === 'USER' ? { requestedBy: currentUser.id } : {}),
    } }),
    db.receiptEditRequest.count({ where: { status: ReceiptEditRequestStatus.PENDING, requestedBy, receipt: receiptWhere } }),
    db.detailEditRequest.count({ where: { status: DetailEditRequestStatus.PENDING, requestedBy, detail: detailWhere } }),
    db.swiftEditRequest.count({ where: { status: SwiftEditRequestStatus.PENDING, requestedBy, swift: buildSwiftVisibilityWhere(ownerIds) } }),
    currentUser.role === 'ADMIN'
      ? relocationInbox(currentUser).then(rows => rows.filter(row => row.canReview).length)
      : 0,
  ]);

  const withDates = await refreshSourceInvoiceDateRows(visibleInvoices);
  const outstandingSnapshot = buildDashboardOutstandingSnapshot(withDates, Date.now(), {
    ...currentUser, readIds: withDates.some(i => i.orders.some(o => o.relocations?.length))
      ? (await customerAccessWhere(currentUser)).ownerId.in : [],
  });

  for (const invoice of visibleInvoices) {
    for (const order of invoice.orders) {
      const computed = outstandingSnapshot.orderBalances.get(order.id) ?? 0;
      const comparison = compareStoredOrderBalance({ stored: order.orderBalance, computed });
      if (!comparison.matches) {
            logger.warn('Dashboard order balance cache mismatch', {
              orderId: order.id,
              orderNo: order.orderNo,
              stored: comparison.stored,
              computed: comparison.computed,
              difference: comparison.difference,
            });
      }
    }
  }

  return {
    invoiceCount,
    unpaidTotal: outstandingSnapshot.unpaidTotal,
    pendingReceipts: pendingReceiptRows.filter(row => row.generatedByBalanceTransfer?.state !== 'VOIDED').length,
    pendingReceiptsAmount: addMoney(pendingReceiptRows.map(effectiveReceiptAmount)).toNumber(),
    waitingSwift,
    pendingDeletion: pendingDeletionRequests
      + pendingReceiptEditRequests
      + pendingDetailEditRequests
      + pendingSwiftEditRequests
      + pendingRelocations,
    pendingRelocations,
    recentReceipts: recentReceipts.map((receipt) => ({
      id: receipt.id,
      orderNo: receipt.orderNo,
      receiptNo: receipt.receiptNo,
      usd: Number(receipt.usd),
      status: receipt.status,
    })),
    recentDetails: recentDetails.map((detail) => ({
      id: detail.id,
      itemCount: detail._count.items,
      totalAmount: Number(detail.totalAmount),
      status: detail.status,
    })),
    releasedInvoices: outstandingSnapshot.releasedInvoices,
    customerOutstanding: outstandingSnapshot.customerOutstanding,
    outstandingTotals: outstandingSnapshot.outstandingTotals,
    sourceDatesStale: withDates.some(row => row.sourceMetadataStale === true),
  };
}
