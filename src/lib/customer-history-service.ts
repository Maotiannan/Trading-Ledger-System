import {addMoney} from './money';
import {buyerWhere,activeMoves,attributedOrders} from './relocation/portions';
import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { refreshSourceInvoiceDateRows } from '@/lib/integrations/mucont-invoice-metadata';
import { apiErrorCodes, createApiError } from '@/lib/api-error';
import { computeOrderBalanceFromReceipts } from '@/lib/order-balance';
import { activeSettlements } from '@/lib/settlement/balance';
import { receiptBalanceSelect, paymentAllocationsSelect } from '@/lib/prepayments/balance-select';
import {
  normalizeCustomerHistoryPagination,
  paginateCustomerHistoryRows,
  sortCustomerHistoryOrders,
} from '@/lib/customer-order-history-pagination';
import { buildCompositeOrderLookupCandidates, normalizeOrderIdentifier } from '@/lib/order-name-kernel';
import { canReadReceiptHistoryImage, projectReceiptHistoryPayment, receiptHistoryPaymentSelect } from '@/lib/receipt-history-payment';
import { customerBusinessNames } from '@/lib/customer-business-label';

function trimStr(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function toDateText(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value).trim();
  return text ? text.slice(0, 10) : null;
}

function orderMatchesOrderName(orderNo: string | null | undefined, normalizedOrderName: string): boolean {
  if (!normalizedOrderName) return false;
  if (normalizeOrderIdentifier(orderNo) === normalizedOrderName) return true;
  return buildCompositeOrderLookupCandidates(orderNo).orderNameCandidates
    .some((candidate) => candidate.normalizedOrderName === normalizedOrderName);
}

function combineWhere<T extends Record<string, unknown>>(base: T, scope?: Record<string, unknown>): T | { AND: Array<T | Record<string, unknown>> } {
  if (!scope || Object.keys(scope).length === 0) return base;
  return { AND: [base, scope] };
}

export type CustomerHistoryReadInput = {
  customerId: string;
  orderName?: string | null;
  orderPage?: unknown;
  orderPageSize?: unknown;
  receiptPage?: unknown;
  receiptPageSize?: unknown;
  defaultOrderPageSize?: number;
  defaultReceiptPageSize?: number;
  customerWhere?: Prisma.CustomerWhereInput;
  orderWhere?: Prisma.OrderWhereInput;
  receiptWhere?: Prisma.ReceiptWhereInput;
  ownerIds: string[];
};

export async function readCustomerHistory(input: CustomerHistoryReadInput) {
  const customerId = trimStr(input.customerId);
  const orderName = trimStr(input.orderName);
  const normalizedOrderName = normalizeOrderIdentifier(orderName);
  if (!customerId) {
    throw createApiError({ code: apiErrorCodes.BAD_REQUEST, status: 400, message: '缺少客户' });
  }

  const customer = await db.customer.findFirst({
    where: combineWhere({ id: customerId }, input.customerWhere as Record<string, unknown> | undefined),
    select: {
      id: true,
      mark: true,
      orderName: true,
      name: true,
      orderNames: {
        select: {
          orderName: true,
          normalizedOrderName: true,
          isPrimary: true,
        },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  });
  if (!customer) {
    throw createApiError({ code: apiErrorCodes.RESOURCE_NOT_FOUND, status: 404, message: '客户不存在或无权限' });
  }

  if (normalizedOrderName) {
    const isKnownOrderName = normalizeOrderIdentifier(customer.orderName) === normalizedOrderName
      || customer.orderNames.some((row) => row.normalizedOrderName === normalizedOrderName);
    if (!isKnownOrderName) {
      throw createApiError({ code: apiErrorCodes.BAD_REQUEST, status: 400, message: 'ORDER_NAME不属于该客户' });
    }
  }

  const orderPaginationRequest = normalizeCustomerHistoryPagination(
    { page: input.orderPage, pageSize: input.orderPageSize },
    { defaultPageSize: input.defaultOrderPageSize },
  );
  const receiptPaginationRequest = normalizeCustomerHistoryPagination(
    { page: input.receiptPage, pageSize: input.receiptPageSize },
    { defaultPageSize: input.defaultReceiptPageSize },
  );

  const orderRows = await db.order.findMany({
    where: combineWhere(buyerWhere([customerId]), input.orderWhere as Record<string, unknown> | undefined),
    include: {
      invoice: {
        select: { id: true, invNo: true, shipDate: true, releaseDate: true, mucontSource: { select: { invoiceBatchId: true } } },
      },
      relocations:activeMoves,
      receipts: { select: receiptBalanceSelect },
      settlements: activeSettlements, paymentAllocations: paymentAllocationsSelect,
    },
    orderBy: [{ createdAt: 'desc' }],
  });

  const sourceDates = await refreshSourceInvoiceDateRows([...new Map(orderRows.filter((row) => row.invoice?.mucontSource).map((row) => [row.invoice.id, row.invoice])).values()]);
  const datesByInvoice = new Map(sourceDates.map((row) => [row.id, row]));
  const sortedOrders = sortCustomerHistoryOrders(orderRows
    .filter(row=>!normalizedOrderName||row.relocations?.some(m=>m.customerId===customerId)||orderMatchesOrderName(row.orderNo,normalizedOrderName))
    .flatMap(row=>attributedOrders(row,Array.isArray(row.receipts)?computeOrderBalanceFromReceipts(row):row.orderBalance,true)
      .filter(s=>!row.relocations?.length||s.customerId===customerId)
      .map(s=>({...s, origin: row.customerId === customerId})))
    .map((row) => ({
      id: row.id,
      orderNo: row.orderNo,
      invNo: row.invoice?.invNo || null,
      amount: Number(row.amount),
      outstanding: row.outstanding,
      ...(row.pending ? { pending: true } : row.origin && row.relocations?.length ? {
        transferredOut: true, pending: row.relocations.some(move => !!move.pendingMode && move.customerId !== customerId)
      } : {}),
      shipDate: (datesByInvoice.get(row.invoice?.id) || row.invoice)?.shipDate || null,
      releaseDate: (datesByInvoice.get(row.invoice?.id) || row.invoice)?.releaseDate || null,
      createdAt: row.createdAt,
    })));
  const { items: orders, pagination: orderPagination } = paginateCustomerHistoryRows(
    sortedOrders,
    orderPaginationRequest.page,
    orderPaginationRequest.pageSize,
  );

  const orderIds=orderRows.map(o=>o.id);
  const receiptWhere = combineWhere({ OR:[{customerId},{attributedPayments:{some:{orderId:{in:orderIds},customerId,closedAt:null}}}] }, input.receiptWhere as Record<string, unknown> | undefined);
  const totalReceipts = await db.receipt.count({ where: receiptWhere });
  const receiptTotalPages = Math.max(1, Math.ceil(totalReceipts / receiptPaginationRequest.pageSize));
  const receiptPage = Math.min(receiptPaginationRequest.page, receiptTotalPages);
  const receipts = await db.receipt.findMany({
    where: receiptWhere,
    select: {
      id: true,
      receiptNo: true,
      orderNo: true,
      invNo: true,
      ...receiptHistoryPaymentSelect,
      customerId:true,
      attributedPayments:{where:{closedAt:null},select:{customerId:true,kind:true,amount:true,orderId:true,relocation:{select:{pendingMode:true}}}},
      date: true,
      createdAt: true,
      imageUrl: true,
      imageName: true,
      creator: { select: { name: true, email: true } },
      order: { select: { invoice: { select: { invNo: true } } } },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    skip: (receiptPage - 1) * receiptPaginationRequest.pageSize,
    take: receiptPaginationRequest.pageSize,
  });

  const orderNames = customerBusinessNames(customer);

  return {
    datesByInvoice,
    data: {
      customer: {
        id: customer.id,
        mark: customer.mark,
        name: customer.name,
      },
      orderNames,
      sourceDatesStale: sourceDates.some(row => row.sourceMetadataStale === true),
      orders: orders.map(({ shipDate: _shipDate, releaseDate: _releaseDate, createdAt: _createdAt, ...row }) => row),
      orderPagination,
      receipts: receipts.map((row) => {
        const visibleImage = canReadReceiptHistoryImage(row.generatedByBalanceTransfer, input.ownerIds);
        const payment=projectReceiptHistoryPayment(row,input.ownerIds);
        const entries=row.attributedPayments||[];
        const assigned=entries.filter(p=>p.customerId===customerId&&orderIds.includes(p.orderId||'')&&!['EXCESS','UNMATCHED','PENDING_RETURN'].includes(p.kind));
        if(entries.length){
          if(row.customerId!==customerId)payment.cashInflowAmount=0;
          const usedElsewhere=addMoney(entries.filter(p=>p.orderId===row.orderId&&!['EXCESS','UNMATCHED','PENDING_RETURN'].includes(p.kind)).map(p=>p.amount));
          const original=row.customerId===customerId?Math.max(0,Number(payment.appliedToOrderAmount)-usedElsewhere.toNumber()):0;
          payment.appliedToOrderAmount=addMoney([original,...assigned.map(p=>p.amount)]).toNumber();
        }
        return {
          id: row.id,
          receiptNo: row.receiptNo,...(assigned.some(p=>p.relocation?.pendingMode)?{pending:true}:{}),
          orderNo: row.orderNo,
          invNo: row.invNo,
          boundInvNo: row.order?.invoice?.invNo || row.invNo || null,
          usd: Number(row.usd),
          status: row.status,
          ...payment,
          date: toDateText(row.date),
          createdAt: row.createdAt.toISOString(),
          imageUrl: visibleImage ? row.imageUrl : null,
          imageName: visibleImage ? row.imageName : null,
          creatorName: row.creator?.name || null,
          creatorEmail: row.creator?.email || null,
        };
      }),
      receiptPagination: {
        page: receiptPage,
        pageSize: receiptPaginationRequest.pageSize,
        totalItems: totalReceipts,
        totalPages: receiptTotalPages,
      },
    },
  };
}
