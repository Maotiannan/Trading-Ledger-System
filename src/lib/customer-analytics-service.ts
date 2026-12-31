import {activeMoves,portions,buyerWhere,type Move} from './relocation/portions';
import {addMoney,toDecimal} from './money';
import type { Prisma } from '@prisma/client';
import { apiErrorCodes, createApiError } from '@/lib/api-error';
import {
  calculateAnnualAmountRanking,
  calculatePaymentCapacityRanking,
  calculatePaymentCycleRanking,
} from '@/lib/customer-analytics';
import { getCustomerAnalyticsSettings } from '@/lib/customer-analytics-settings';
import type {
  CustomerAnalyticsAnnualDetail,
  CustomerAnalyticsCapacityDetail,
  CustomerAnalyticsCycleDetail,
  CustomerAnalyticsDetailDto,
  CustomerAnalyticsDetailResponse,
  CustomerAnalyticsMetric,
  CustomerAnalyticsOrderInput,
  CustomerAnalyticsPeriod,
  CustomerAnalyticsQuality,
  CustomerAnalyticsRankingResponse,
  CustomerAnalyticsReceiptInput,
  CustomerAnalyticsSettings,
} from '@/lib/customer-analytics-types';
import { activeSettlements, rounding, type Adjustments } from './settlement/balance';
import { db } from '@/lib/db';
import { refreshSourceInvoiceDateRows } from '@/lib/integrations/mucont-invoice-metadata';
import { activeBusinessInvoiceWhere } from '@/lib/outstanding-invoice-scope';
import { logger } from '@/lib/logger';
import { effectiveReceiptAmount, type OrderBalanceReceiptInput } from '@/lib/order-balance';
import { receiptTransferAmountSelect } from '@/lib/prepayments/balance-select';
import type { CurrentUser } from '@/lib/request-auth';
import {
  buildCustomerVisibilityWhere,
  buildOrderVisibilityWhere,
  buildReceiptVisibilityWhere,
  getOwnerVisibleIds,
} from '@/lib/resource-visibility';

type CustomerAnalyticsRequest = {
  metric: CustomerAnalyticsMetric;
  year?: number;
  asOf?: Date;
};

type CustomerAnalyticsDetailRequest = CustomerAnalyticsRequest & {
  customerId: string;
};

type RawAnalyticsOrder = {
  settlements?:Adjustments['settlements'];
  relocations?:Move[];
  id: string;
  customerId: string | null;
  orderNo: string;
  amount: CustomerAnalyticsOrderInput['amount'];
  invoice: {
    id: string;
    invNo: string;
    releaseDate: Date | null;
    mucontSource?: { invoiceBatchId: string } | null;
  };
  receipts?: Array<CustomerAnalyticsReceiptInput & OrderBalanceReceiptInput & {
    customerId?:string|null;
    generatedByBalanceTransfer?: { state: string; completedAt?: Date | null } | null;
  }>;
  paymentAllocations?: Array<{ id: string; amount: CustomerAnalyticsReceiptInput['usd']; appliedAt: Date | null;
    funding: { active: boolean; receipt: CustomerAnalyticsReceiptInput | null } }>;
};

type AnalyticsCalculationResult = ReturnType<
  | typeof calculateAnnualAmountRanking
  | typeof calculatePaymentCapacityRanking
  | typeof calculatePaymentCycleRanking
>;

const customerIdentitySelect = {
  id: true,
  companyName: true,
  name: true,
  mark: true,
} as const satisfies Prisma.CustomerSelect;

const annualOrderSelect = {
  relocations:activeMoves,
  id: true,
  customerId: true,
  orderNo: true,
  amount: true,
  invoice: {
    select: {
      id: true,
      invNo: true,
      releaseDate: true,
      mucontSource: { select: { invoiceBatchId: true } },
    },
  },
} as const satisfies Prisma.OrderSelect;

const receiptCalculationSelect = {
  customerId:true,
  attributedPayments:{where:{closedAt:null,kind:{in:['UNMATCHED','PENDING_RETURN','EXCESS'] as string[]}},select:{amount:true}},
  id: true,
  usd: true,
  status: true,
  date: true,
  createdAt: true,
  isDeposit: true,
  funding: { select: { id: true } },
  ...receiptTransferAmountSelect,
  generatedByBalanceTransfer: { select: { state: true, completedAt: true } },
} as const satisfies Prisma.ReceiptSelect;

function orderWithReceiptsSelect(receiptWhere: Prisma.ReceiptWhereInput) {
  return {
    ...annualOrderSelect,
    settlements:activeSettlements,
    paymentAllocations: { where: { state: 'APPLIED' }, select: { id: true, amount: true, appliedAt: true,
      funding: { select: { active: true, receipt: { select: receiptCalculationSelect } } } } },
    receipts: {
      where: receiptWhere,
      select: receiptCalculationSelect,
    },
  } satisfies Prisma.OrderSelect;
}

function requireAnnualYear(metric: CustomerAnalyticsMetric, year: number | undefined): number | undefined {
  if (metric !== 'annual-amount') return undefined;
  if (!Number.isInteger(year) || (year as number) < 1900 || (year as number) > 3000) {
    throw createApiError({
      code: apiErrorCodes.BAD_REQUEST,
      status: 400,
      message: '年度下单金额排行需要有效年份',
      detail: { year },
    });
  }
  return year;
}

function fixedAsOf(value: Date | undefined): Date {
  const asOf = value ? new Date(value) : new Date();
  if (!Number.isFinite(asOf.getTime())) {
    throw createApiError({
      code: apiErrorCodes.BAD_REQUEST,
      status: 400,
      message: '客户分析时间无效',
    });
  }
  return asOf;
}

export function normalizeAnalyticsOrders(rows: RawAnalyticsOrder[], metric: CustomerAnalyticsMetric): CustomerAnalyticsOrderInput[] {
  return rows.flatMap((row):CustomerAnalyticsOrderInput[]=>{
    const normalized:CustomerAnalyticsOrderInput = {
    id: row.id,
    customerId: row.customerId,
    orderNo: row.orderNo,
    invNo: row.invoice.invNo,
    releaseDate: row.invoice.releaseDate,
    amount: row.amount,
    ...(metric==='payment-cycle' && row.settlements?.length ? {roundingAdjustment:rounding(row,row.customerId??undefined).toNumber()}:{}),
    receipts: metric === 'annual-amount' ? [] : metric === 'payment-capacity'
      ? (row.receipts || []).filter(receipt => !receipt.generatedByBalanceTransfer || receipt.generatedByBalanceTransfer.state === 'LEGACY')
        .map(receipt => receipt.status === 'TRANSFERRED' ? { ...receipt, status: 'RECEIVED' } : receipt)
      : [
      ...(row.receipts || []).filter(receipt => !receipt.funding).map(receipt => {
        const postingTime = receipt.generatedByBalanceTransfer?.completedAt;
        return { ...receipt, usd: effectiveReceiptAmount(receipt).minus(addMoney((receipt.attributedPayments||[]).map(p=>p.amount))), date: postingTime || receipt.date };
      }),
      ...(row.paymentAllocations || []).flatMap(allocation => {
        const receipt = allocation.funding.receipt;
        if (!allocation.funding.active || !receipt || receipt.status === 'SIGNING_PENDING') return [];
        return [{ ...receipt, id: `allocation:${allocation.id}`, usd: allocation.amount,
          date: allocation.appliedAt || receipt.date, createdAt: allocation.appliedAt || receipt.createdAt }];
      }),
    ],
    };
    if(metric==='payment-capacity'){
      const byPayer=new Map<string|null,typeof normalized.receipts>();
      for(const r of normalized.receipts){
        const payer=(r as {customerId?:string|null}).customerId||row.customerId;
        if(!byPayer.has(payer))byPayer.set(payer,[]);
        byPayer.get(payer)!.push(r);
      }
      return byPayer.size?Array.from(byPayer,([customerId,receipts])=>({...normalized,customerId,receipts})):[normalized];
    }
    if(!row.relocations?.length)return [normalized];
    return portions(row,0).filter(s=>s.amount.gt(0)).map(s=>({
      ...normalized,amount:s.amount,customerId:s.customerId,
      ...(metric==='payment-cycle' && row.settlements?.length ? {roundingAdjustment:rounding(row,s.customerId).toNumber()}:{}),
      receipts:normalized.receipts.flatMap(r=>{
        const allocation=row.paymentAllocations?.find(a=>'allocation:'+a.id===r.id);
        const receiptId=allocation?.funding.receipt?.id||r.id;
        const siblings=allocation?row.paymentAllocations!.filter(a=>a.funding.receipt?.id===receiptId):[];
        if(allocation&&siblings[0]!==allocation)return [];
        const original=allocation?addMoney(siblings.map(a=>a.amount)):toDecimal(r.usd);
        const credited=row.relocations!.flatMap(m=>m.payments.filter(p=>p.receiptId===receiptId)
          .map(p=>({customerId:m.customerId,amount:p.amount})));
        const usd=s.customerId===row.customerId?original.minus(addMoney(credited.map(p=>p.amount))):addMoney(credited.filter(p=>p.customerId===s.customerId).map(p=>p.amount));
        return usd.gt(0)?[{...r,id:r.id+':'+s.customerId,usd}]:[];
      })
    }));
  });
}

async function analyticsOrders(rows: RawAnalyticsOrder[], metric: CustomerAnalyticsMetric) {
  if (metric === 'payment-capacity') return { orders: normalizeAnalyticsOrders(rows, metric), sourceDatesStale: false };
  const unique = new Map(rows.filter(row => row.invoice.mucontSource).map(row => [row.invoice.id, row.invoice]));
  const dates = await refreshSourceInvoiceDateRows([...unique.values()]);
  const byId = new Map(dates.map(invoice => [invoice.id, invoice]));
  return {
    orders: normalizeAnalyticsOrders(rows.map(row => ({ ...row, invoice: byId.get(row.invoice.id) ?? row.invoice })), metric),
    sourceDatesStale: dates.some(row => row.sourceMetadataStale === true),
  };
}

function calculateMetric(input: {
  metric: CustomerAnalyticsMetric;
  customers: Parameters<typeof calculateAnnualAmountRanking>[0]['customers'];
  orders: CustomerAnalyticsOrderInput[];
  year?: number;
  asOf: Date;
  settings: CustomerAnalyticsSettings;
}): AnalyticsCalculationResult {
  if (input.metric === 'annual-amount') {
    return calculateAnnualAmountRanking({
      customers: input.customers,
      orders: input.orders,
      year: input.year!,
    });
  }
  if (input.metric === 'payment-capacity') {
    return calculatePaymentCapacityRanking({
      customers: input.customers,
      orders: input.orders,
      asOf: input.asOf,
      settings: input.settings,
    });
  }
  return calculatePaymentCycleRanking({
    customers: input.customers,
    orders: input.orders,
    asOf: input.asOf,
    settings: input.settings,
  });
}

function serializePeriod(period: CustomerAnalyticsPeriod): CustomerAnalyticsRankingResponse['period'] {
  return {
    start: period.start.toISOString(),
    endExclusive: period.endExclusive.toISOString(),
  };
}

function serializeDetail(metric: CustomerAnalyticsMetric, detail: unknown): CustomerAnalyticsDetailDto | null {
  if (!detail) return null;
  if (metric === 'annual-amount') {
    const annual = detail as CustomerAnalyticsAnnualDetail;
    return {
      ...annual,
      orders: annual.orders.map((order) => ({
        ...order,
        releaseDate: order.releaseDate.toISOString(),
      })),
    };
  }
  if (metric === 'payment-capacity') {
    const capacity = detail as CustomerAnalyticsCapacityDetail;
    return {
      ...capacity,
      months: capacity.months.map((month) => ({
        ...month,
        receipts: month.receipts.map((receipt) => ({
          ...receipt,
          effectiveDate: receipt.effectiveDate.toISOString(),
        })),
      })),
    };
  }
  const cycle = detail as CustomerAnalyticsCycleDetail;
  return {
    ...cycle,
    orders: cycle.orders.map((order) => ({
      ...order,
      releaseDate: order.releaseDate.toISOString(),
    })),
  };
}

function unboundReceiptCount(
  metric: CustomerAnalyticsMetric,
  receiptWhere: Prisma.ReceiptWhereInput,
): Promise<number> {
  if (metric === 'annual-amount') return Promise.resolve(0);
  return db.receipt.count({
    where: {
      AND: [
        receiptWhere,
        { OR: [{ orderId: null }, { order: { customerId: null } }] },
      ],
    },
  });
}

function combineScope<T extends Record<string, unknown>>(
  identity: T,
  scope: Record<string, unknown>,
): { AND: Array<T | Record<string, unknown>> } {
  return { AND: [identity, scope] };
}

function qualityForLog(quality: CustomerAnalyticsQuality) {
  return {
    missingReleaseDateOrders: quality.missingReleaseDateOrders,
    receiptDateFallbacks: quality.receiptDateFallbacks,
    unboundReceipts: quality.unboundReceipts,
    invalidOrderAmounts: quality.invalidOrderAmounts,
    invalidReceiptAmounts: quality.invalidReceiptAmounts,
    futureDatedReceipts: quality.futureDatedReceipts,
  };
}

export async function getCustomerAnalyticsRanking(
  currentUser: CurrentUser,
  request: CustomerAnalyticsRequest,
): Promise<CustomerAnalyticsRankingResponse> {
  const startedAt = Date.now();
  const asOf = fixedAsOf(request.asOf);
  const year = requireAnnualYear(request.metric, request.year);
  const ownerIds = await getOwnerVisibleIds(currentUser);
  const customerWhere = buildCustomerVisibilityWhere(ownerIds);
  const orderScope = buildOrderVisibilityWhere(ownerIds);
  const orderWhere = request.metric === 'payment-capacity' ? orderScope : { ...orderScope, invoice: activeBusinessInvoiceWhere };
  const receiptWhere = buildReceiptVisibilityWhere(ownerIds);
  const includeReceipts = request.metric !== 'annual-amount';

  const [settings, customers, rawOrders, unboundReceipts] = await Promise.all([
    getCustomerAnalyticsSettings(),
    db.customer.findMany({ where: customerWhere, select: customerIdentitySelect }),
    db.order.findMany({
      where: orderWhere,
      select: includeReceipts ? orderWithReceiptsSelect(receiptWhere) : annualOrderSelect,
    }),
    unboundReceiptCount(request.metric, receiptWhere),
  ]);
  const { orders, sourceDatesStale } = await analyticsOrders(rawOrders as RawAnalyticsOrder[], request.metric);
  const calculated = calculateMetric({
    metric: request.metric,
    customers,
    orders,
    year,
    asOf,
    settings,
  });
  const quality = { ...calculated.quality, unboundReceipts };
  const response: CustomerAnalyticsRankingResponse = {
    metric: request.metric,
    sourceDatesStale,
    asOf: asOf.toISOString(),
    settings,
    period: serializePeriod(calculated.period),
    availableYears: 'availableYears' in calculated ? calculated.availableYears : [],
    quality,
    totalVisibleCustomers: customers.length,
    totalResultCustomers: calculated.items.length,
    items: calculated.items,
  };

  logger.info('Customer analytics ranking calculated', {
    metric: request.metric,
    durationMs: Date.now() - startedAt,
    visibleCustomers: customers.length,
    visibleOrders: orders.length,
    resultCustomers: calculated.items.length,
    quality: qualityForLog(quality),
  });
  return response;
}

export async function getCustomerAnalyticsDetail(
  currentUser: CurrentUser,
  request: CustomerAnalyticsDetailRequest,
): Promise<CustomerAnalyticsDetailResponse> {
  const startedAt = Date.now();
  const asOf = fixedAsOf(request.asOf);
  const year = requireAnnualYear(request.metric, request.year);
  const customerId = String(request.customerId || '').trim();
  if (!customerId) {
    throw createApiError({
      code: apiErrorCodes.BAD_REQUEST,
      status: 400,
      message: '缺少客户',
    });
  }

  const ownerIds = await getOwnerVisibleIds(currentUser);
  const customerWhere = buildCustomerVisibilityWhere(ownerIds);
  const orderScope = buildOrderVisibilityWhere(ownerIds);
  const orderWhere = request.metric === 'payment-capacity' ? orderScope : { ...orderScope, invoice: activeBusinessInvoiceWhere };
  const receiptWhere = buildReceiptVisibilityWhere(ownerIds);
  const customer = await db.customer.findFirst({
    where: combineScope({ id: customerId }, customerWhere as Record<string, unknown>),
    select: customerIdentitySelect,
  });
  if (!customer) {
    throw createApiError({
      code: apiErrorCodes.RESOURCE_NOT_FOUND,
      status: 404,
      message: '客户不存在或无权限',
    });
  }

  const includeReceipts = request.metric !== 'annual-amount';
  const [settings, rawOrders, unboundReceipts] = await Promise.all([
    getCustomerAnalyticsSettings(),
    db.order.findMany({
      where: combineScope(request.metric==='payment-capacity'?{OR:[...buyerWhere([customerId]).OR,{receipts:{some:{customerId,...receiptWhere}}}]}:buyerWhere([customerId]), orderWhere as Record<string, unknown>),
      select: includeReceipts ? orderWithReceiptsSelect(receiptWhere) : annualOrderSelect,
    }),
    unboundReceiptCount(request.metric, receiptWhere),
  ]);
  const { orders, sourceDatesStale } = await analyticsOrders(rawOrders as RawAnalyticsOrder[], request.metric);
  const calculated = calculateMetric({
    metric: request.metric,
    customers: [customer],
    orders,
    year,
    asOf,
    settings,
  });
  const row = calculated.items.find((item) => item.customerId === customerId);
  const detail = calculated.detailsByCustomer[customerId];
  const quality = { ...calculated.quality, unboundReceipts };
  const response: CustomerAnalyticsDetailResponse = {
    metric: request.metric,
    sourceDatesStale,
    asOf: asOf.toISOString(),
    settings,
    period: serializePeriod(calculated.period),
    availableYears: 'availableYears' in calculated ? calculated.availableYears : [],
    quality,
    customer,
    value: row?.value ?? 0,
    detail: serializeDetail(request.metric, detail),
  };

  logger.info('Customer analytics detail calculated', {
    metric: request.metric,
    durationMs: Date.now() - startedAt,
    visibleOrders: orders.length,
    hasResult: Boolean(row),
    quality: qualityForLog(quality),
  });
  return response;
}
