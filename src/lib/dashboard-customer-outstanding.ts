import {activeMoves,attributedOrders,type Move} from './relocation/portions';
import type { Prisma } from '@prisma/client';
import { formatOrderNameDisplay } from '@/lib/display-format';
import { addMoney, moneyToNumber, type MoneyInput } from '@/lib/money';
import { computeOrderBalanceFromReceipts, type OrderBalanceReceiptInput, type OrderPaymentAllocationInput } from '@/lib/order-balance';
import { activeSettlements, type Adjustments } from '@/lib/settlement/balance';
import { receiptBalanceSelect, paymentAllocationsSelect } from '@/lib/prepayments/balance-select';
import { customerBusinessLabel, customerBusinessSelect, type CustomerBusinessProfile } from '@/lib/customer-business-label';

export type DashboardOutstandingOrderInput = Adjustments & {
  id: string;
  relocations?:Move[];
  orderNo: string;
  customerId: string | null;
  customerName: string | null;
  customerMark: string | null;
  customer?: CustomerBusinessProfile | null;
  amount: MoneyInput;
  orderBalance: MoneyInput;
  receipts: OrderBalanceReceiptInput[];
  paymentAllocations?: OrderPaymentAllocationInput[];
};

export type DashboardOutstandingInvoiceInput = {
  id: string;
  invNo: string;
  releaseDate: Date | null;
  orders: DashboardOutstandingOrderInput[];
};

export type DashboardReleasedInvoice = {
  id: string;
  invNo: string;
  releaseDate: string;
  daysSinceRelease: number;
  outstanding: number;
  orders: Array<{
    orderId: string;
    orderNo: string;
    amount: number;
    outstanding: number;
  }>;
};

export type DashboardCustomerOutstandingOrder = {
  pendingDue?:number;
  orderId: string;
  orderNo: string;
  invNo: string;
  outstanding: number;
  statusGroup: 'IN_TRANSIT' | 'RELEASED';
  releaseDate: string | null;
  daysSinceRelease: number | null;
};

export type DashboardCustomerOutstanding = {
  customerId: string | null;
  customerKey: string;
  customerLabel: string;
  customerMark: string;
  totalOutstanding: number;
  statusSubtotals: {
    inTransit: number;
    released: number;
  };
  orders: DashboardCustomerOutstandingOrder[];
};

export type DashboardOutstandingSnapshot = {
  orderBalances: Map<string, number>;
  unpaidTotal: number;
  releasedInvoices: DashboardReleasedInvoice[];
  customerOutstanding: DashboardCustomerOutstanding[];
  outstandingTotals: { released: number; inTransit: number };
};

export function dashboardOutstandingInvoiceSelect(orderWhere: Prisma.OrderWhereInput) {
  return {
    id: true,
    invNo: true,
    releaseDate: true,
    mucontSource: { select: { invoiceBatchId: true } },
    orders: {
      where: orderWhere,
      select: {
        id: true,
        orderNo: true,
        relocations: activeMoves,
        customerId: true,
        customerName: true,
        customerMark: true,
        customer: { select: customerBusinessSelect },
        amount: true,
        orderBalance: true,
        receipts: { select: receiptBalanceSelect },
        settlements: activeSettlements, paymentAllocations: paymentAllocationsSelect,
      },
    },
  } as const;
}

export function buildDashboardOutstandingSnapshot(
  invoices: DashboardOutstandingInvoiceInput[],
  nowMs = Date.now(),
  viewer?: { id: string; role: string; readIds?: string[] },
  collectibleOnly = false,
): DashboardOutstandingSnapshot {
  const orderBalances = new Map<string, number>();
  for (const invoice of invoices) {
    for (const order of invoice.orders) {
      orderBalances.set(order.id, computeOrderBalanceFromReceipts({
        amount: order.amount,
        receipts: order.receipts,
        paymentAllocations: order.paymentAllocations,
      }));
    }
  }

  const balanceFor = (orderId: string) => orderBalances.get(orderId) ?? 0;
  const orderDues = new Map<string, number>();
  const releasedInvoices: DashboardReleasedInvoice[] = [];
  const inTransitBalances: number[] = [];
  const customerOutstandingMap = new Map<string, DashboardCustomerOutstanding>();

  for (const invoice of invoices) {
    const positiveBalances: number[] = [];

    for (const row of invoice.orders) for(const order of attributedOrders(row,balanceFor(row.id))){
      const outstanding = Math.max(moneyToNumber(addMoney([order.outstanding,collectibleOnly?-order.pendingDue:0])), 0);
      if (outstanding <= 0) continue;
      orderDues.set(row.id, moneyToNumber(addMoney([orderDues.get(row.id), outstanding])));
      positiveBalances.push(outstanding);
      if (!invoice.releaseDate) inTransitBalances.push(outstanding);
      // The invoice total is visible, but that does not grant access to its new buyers.
      const recipient = row.relocations?.find(m => m.customerId === order.customerId);
      if (recipient && viewer && !viewer.readIds?.includes(recipient.customer.ownerId)) continue;

      const customerLabel = customerBusinessLabel(order.customer, order.customerMark || order.orderNo);
      const customerKey = order.customerId ? `customer:${order.customerId}` : `order:${order.id}`;
      const daysSinceRelease = invoice.releaseDate
        ? Math.max(0, Math.floor((nowMs - invoice.releaseDate.getTime()) / 86_400_000))
        : null;
      const statusGroup = invoice.releaseDate ? 'RELEASED' : 'IN_TRANSIT';
      const entry = customerOutstandingMap.get(customerKey) || {
        customerId: order.customerId,
        customerKey,
        customerLabel,
        customerMark: order.customer ? String(order.customer.mark || '').trim() : order.customerMark || order.orderNo,
        totalOutstanding: 0,
        statusSubtotals: { inTransit: 0, released: 0 },
        orders: [],
      } satisfies DashboardCustomerOutstanding;

      entry.orders.push({
        ...(order.pendingDue&&!collectibleOnly?{pendingDue:order.pendingDue}:{}),
        orderId: order.id,
        orderNo: formatOrderNameDisplay(order.orderNo),
        invNo: invoice.invNo,
        outstanding,
        statusGroup,
        releaseDate: invoice.releaseDate ? invoice.releaseDate.toISOString() : null,
        daysSinceRelease,
      });
      customerOutstandingMap.set(customerKey, entry);
    }

    if (invoice.releaseDate && positiveBalances.length) {
      const daysSinceRelease = Math.max(0, Math.floor((nowMs - invoice.releaseDate.getTime()) / 86_400_000));
      releasedInvoices.push({
        id: invoice.id,
        invNo: invoice.invNo,
        releaseDate: invoice.releaseDate.toISOString(),
        daysSinceRelease,
        outstanding: moneyToNumber(addMoney(positiveBalances)),
        orders: invoice.orders
          .map((order) => ({
            orderId: order.id,
            orderNo: formatOrderNameDisplay(order.orderNo),
            amount: Number(moneyToNumber(order.amount).toFixed(2)),
            outstanding: orderDues.get(order.id) ?? 0,
          }))
          .sort((left, right) => right.outstanding - left.outstanding || left.orderNo.localeCompare(right.orderNo)),
      });
    }
  }

  releasedInvoices.sort((left, right) => (
    right.daysSinceRelease - left.daysSinceRelease
    || left.releaseDate.localeCompare(right.releaseDate)
    || left.invNo.localeCompare(right.invNo)
  ));

  const customerOutstanding = Array.from(customerOutstandingMap.values())
    .map((entry) => ({
      ...entry,
      totalOutstanding: moneyToNumber(addMoney(entry.orders.map(order => order.outstanding))),
      statusSubtotals: {
        inTransit: moneyToNumber(addMoney(entry.orders.filter(order => order.statusGroup === 'IN_TRANSIT').map(order => order.outstanding))),
        released: moneyToNumber(addMoney(entry.orders.filter(order => order.statusGroup === 'RELEASED').map(order => order.outstanding))),
      },
      orders: entry.orders
        .map((order) => ({ ...order, outstanding: Number(order.outstanding.toFixed(2)) }))
        .sort((left, right) => {
          if (left.statusGroup !== right.statusGroup) return left.statusGroup === 'IN_TRANSIT' ? -1 : 1;
          return right.outstanding - left.outstanding || left.orderNo.localeCompare(right.orderNo);
        }),
    }))
    .sort((left, right) => (
      right.totalOutstanding - left.totalOutstanding
      || left.customerLabel.localeCompare(right.customerLabel)
    ));

  return {
    orderBalances,
    unpaidTotal: moneyToNumber(addMoney([...orderDues.values()])),
    releasedInvoices,
    customerOutstanding,
    outstandingTotals: {
      released: moneyToNumber(addMoney(releasedInvoices.map(invoice => invoice.outstanding))),
      inTransit: moneyToNumber(addMoney(inTransitBalances)),
    },
  };
}
