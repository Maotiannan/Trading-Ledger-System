import {resizePending} from '../relocation/resize';
import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { runFinancialTransaction } from '@/lib/transaction';
import { lockOrderBalances } from '@/lib/order-balance-lock';
import { updateOrderBalance, calculateLiveOrderBalance } from '@/lib/order-balance-service';
import { authorizeAllocationWrite } from '@/lib/prepayments/write-context';
import { planFundingPools } from '@/lib/prepayments/service';
import type { FinancialSnapshot } from '@/lib/prepayments/contract';
import { recordAuditEventInTransaction } from '@/lib/audit';
import { normalizeOrderNo, splitCompositeOrderNo } from '@/lib/order-alias';
import { serializeOrderTokens } from '@/lib/tokenizer';
import type { CurrentUser } from '@/lib/request-auth';
import { renameInvoiceNumber, validateInvoiceNumber } from '@/lib/invoice-number';
import { invoiceConflict, MucontInvoiceError } from './mucont-invoice-contract';

import { requireWholeInvoice, writeAliases } from './mucont-invoice-access';

export async function editSourceInvoiceOrder(user: CurrentUser, payload: {
  orderId: string; invNo?: string; orderNo?: string; amount?: number; customerId?: string | null;
  customerMark?: string | null; customerName?: string | null; customerPhone?: string | null; customerCity?: string | null;
}) {
  const link = await db.mucontInvoiceGroup.findUnique({ where: { orderId: payload.orderId }, include: { source: true } });
  if (!link) return null;
  return runFinancialTransaction(async (tx) => {
    await tx.$queryRaw`SELECT invoiceBatchId FROM MucontInvoiceSource WHERE invoiceBatchId = ${link.invoiceBatchId} FOR UPDATE`;
    const currentLink = await tx.mucontInvoiceGroup.findUnique({ where: { orderId: payload.orderId }, include: { source: true } });
    if (!currentLink || currentLink.invoiceBatchId !== link.invoiceBatchId || currentLink.source.invoiceId !== link.source.invoiceId) {
      invoiceConflict('Source identity changed. Refresh before editing.');
    }
    const invoice = await requireWholeInvoice(user, currentLink.source.invoiceId!, true, tx);
    await lockOrderBalances(tx, invoice.orders.map((row) => row.id));
    const before = await tx.order.findUniqueOrThrow({ where: { id: payload.orderId } });
    if (payload.customerId !== undefined && payload.customerId !== before.customerId) invoiceConflict('Changing a source group customer requires explicit reconciliation.');
    for (const field of ['customerMark', 'customerName', 'customerPhone', 'customerCity'] as const) {
      if (payload[field] !== undefined && (payload[field] ?? '').trim() !== (before[field] ?? '').trim()) {
        invoiceConflict('Customer details on a source invoice are read-only. Use Customer Management.');
      }
    }
    const orderNo = payload.orderNo?.trim() || before.orderNo;
    if (orderNo.length > 191 || (payload.amount !== undefined && (!Number.isFinite(payload.amount) || payload.amount < 0))) {
      throw new MucontInvoiceError(422, 'INVALID_ORDER', 'Invalid ORDER NO or amount.');
    }
    const invNo = payload.invNo === undefined ? invoice.invNo : payload.invNo.trim();
    const repriced=await resizePending(tx,user,{id:before.id,orderNo,invoiceId:invoice.id,customerId:before.customerId,
      invNo,amount:payload.amount??Number(before.amount)});
    let fundingPools: string[] = [];
    if (before.paymentAllocationMode) {
      if (await tx.prepaymentPlan.findFirst({ where: { invoiceBatchId: link.invoiceBatchId, state: 'RESERVED' } })) {
        invoiceConflict('Complete or cancel the pending invoice generation before editing locally.');
      }
      const paid = before.amount.minus(await calculateLiveOrderBalance(before.id, tx));
      if (!repriced && new Prisma.Decimal(payload.amount ?? before.amount).lt(paid)) invoiceConflict('Receivable cannot be reduced below the amount already paid.');
      const plan = await tx.prepaymentPlan.findFirst({ where: { invoiceBatchId: link.invoiceBatchId, state: 'APPLIED' }, orderBy: { version: 'desc' } });
      if (plan) fundingPools = await planFundingPools(tx, plan.snapshot as unknown as FinancialSnapshot);
      authorizeAllocationWrite(tx);
    }
    validateInvoiceNumber(invNo);
    const data = repriced ?? await tx.order.update({ where: { id: before.id }, data: {
      orderNo, tokens: serializeOrderTokens(orderNo), amount: payload.amount ?? before.amount,
    } });
    const refs = currentLink.orderRefs as Array<{ sourceOrderNo: string; displayOrderNo: string }>;
    await writeAliases(tx, before.id, [...new Set([...splitCompositeOrderNo(orderNo),
      ...refs.flatMap((row) => splitCompositeOrderNo(row.displayOrderNo))].map(normalizeOrderNo))], fundingPools);
    await updateOrderBalance(before.id, tx, { actorId: user.id, source: 'MUCONT_INVOICE_LOCAL_EDIT' });
    await renameInvoiceNumber(tx, invoice, invNo);
    await recordAuditEventInTransaction(tx, { action: 'MUCONT_INVOICE_LOCAL_EDIT', actorId: user.id, targetType: 'INVOICE', targetId: invoice.id,
      metadata: { orderId: before.id, before: { invNo: invoice.invNo, orderNo: before.orderNo, amount: String(before.amount) },
        after: { invNo, orderNo, amount: String(data.amount) } } });
    return { data, message: 'Source invoice updated locally; receipts are unchanged.' };
  });
}
