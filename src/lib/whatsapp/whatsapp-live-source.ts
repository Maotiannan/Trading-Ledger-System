import {activeMoves,attributedOrders,buyerWhere} from '../relocation/portions';
import {computeOrderBalanceFromReceipts} from '../order-balance';
import type { DbTransactionClient } from '@/lib/transaction';
import type { EmailNotification } from '@prisma/client';
import { formatCustomerPayerLabel } from '@/lib/customer-display';
import { SYSTEM_POOL_INVOICE_NOS } from '@/lib/payment-type-classifier';
import { computeReceiptBalanceAfter } from './whatsapp-buffer';
import { resolveInvoiceDateProjection } from '@/lib/integrations/mucont-invoice-metadata';
import { activeSettlements } from '@/lib/settlement/balance';
import { receiptBalanceSelect, paymentAllocationsSelect } from '@/lib/prepayments/balance-select';

const customerSelect = { id: true, name: true, companyName: true, mark: true, phone: true, notificationLanguage: true } as const;
const split = (value: string | null) => [...new Set((value || '').split('/').map(s => s.trim()).filter(Boolean))];

export async function resolveWhatsAppSource(tx: DbTransactionClient, source: EmailNotification) {
  if (source.receiptId) {
    const receipt = await tx.receipt.findUnique({ where: { id: source.receiptId }, include: {
      customer: { select: customerSelect },
      generatedByBalanceTransfer: { select: { id: true } },
      detailItems: { select: { detailId: true } },
      order: { include: { relocations:activeMoves,receipts: { select: { id: true, createdAt: true, ...receiptBalanceSelect, detailItems: { select: { detailId: true } } } },
        settlements: activeSettlements, paymentAllocations: paymentAllocationsSelect,
        invoice: { include: { mucontSource: true } } } },
    } });
    if (!receipt?.customer || receipt.status === 'SIGNING_PENDING' || receipt.generatedByBalanceTransfer || receipt.receiptNo?.startsWith('TRANSFER-')) return null;
    // Later messages depend on earlier payments too; hold them rather than send
    // a balance including a receipt whose deletion is awaiting approval.
    const dependencies = (receipt.order?.receipts || [receipt]).filter(row => row.createdAt < receipt.createdAt
      || (row.createdAt.getTime() === receipt.createdAt.getTime() && row.id <= receipt.id));
    const paused = Boolean(await tx.deletionRequest.findFirst({ where: { status: 'PENDING', OR: [
      { targetType: 'RECEIPT', targetId: { in: [...new Set([receipt.id, ...dependencies.map(row => row.id),
        ...(receipt.order?.paymentAllocations || []).map(row => row.funding.originalReceiptId)])] } },
      { targetType: 'DETAIL', targetId: { in: [...new Set([...receipt.detailItems, ...dependencies.flatMap(row => row.detailItems)].map(item => item.detailId))] } },
    ] }, select: { id: true } }));
    const customer = receipt.customer;
    const order=receipt.order;
    const share=order?.relocations?.length?attributedOrders(order,computeOrderBalanceFromReceipts(order)).find(s=>s.customerId===customer.id):null;
    if(order?.relocations?.length&&!share)return null;
    const linked=share||order?.customerId===customer.id?order:null;
    const invoice = linked?.invoice && !SYSTEM_POOL_INVOICE_NOS.has(linked.invoice.invNo) ? resolveInvoiceDateProjection(linked.invoice) : null;
    return { customer, paused, snapshot: {
      customerId: customer.id, customerName: formatCustomerPayerLabel(customer), mark: customer.mark,
      language: customer.notificationLanguage, orderId: linked?.id || null,
      orderNos: split(receipt.orderNo), invoiceNo: invoice?.invNo || null,
      receiptNo: receipt.receiptNo || receipt.id, amount: Number(receipt.usd),
      orderBalance: share?.outstanding??(linked ? computeReceiptBalanceAfter(linked, receipt) : null),
      paymentDate: (receipt.date || receipt.createdAt).toISOString(),
      ...(invoice?.shipDate ? { shipmentDate: invoice.shipDate.toISOString() } : {}),
      ...(invoice?.releaseDate ? { releaseDate: invoice.releaseDate.toISOString() } : {}),
    } };
  }
  if (!source.invoiceId || !source.customerId) return null;
  const invoiceRow = await tx.invoice.findUnique({ where: { id: source.invoiceId }, include: {
    mucontSource: true,
    orders: { where: {canceledAt:null,...buyerWhere([source.customerId])}, include: {customer:{select:customerSelect},relocations:activeMoves} },
  } });
  const invoice = invoiceRow && !invoiceRow.canceledAt ? resolveInvoiceDateProjection(invoiceRow) : null;
  const orders=invoice?.orders.filter(o=>!o.relocations?.length||attributedOrders(o,0).some(s=>s.customerId===source.customerId&&(o.customerId===s.customerId||o.relocations.some(m=>m.customerId===s.customerId&&!m.pendingMode))))||[];
  const customer=orders.length?await tx.customer.findUnique({where:{id:source.customerId},select:customerSelect}):null;
  const date = source.type === 'SHIPMENT' ? invoice?.shipDate : invoice?.releaseDate;
  if (!invoice || !customer || !date) return null;
  return { customer, paused: false, snapshot: {
    customerId: customer.id, customerName: formatCustomerPayerLabel(customer), mark: customer.mark,
    language: customer.notificationLanguage, invoiceNo: invoice.invNo,
    orderNos: [...new Set(orders.flatMap(order => split(order.orderNo)))].sort(),
    ...(source.type === 'SHIPMENT' ? { shipmentDate: date.toISOString() } : { releaseDate: date.toISOString() }),
  } };
}
