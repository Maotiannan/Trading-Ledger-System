import { z } from 'zod';
import { db } from '@/lib/db';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { buildInvoiceVisibilityWhere, buildOrderVisibilityWhere } from '@/lib/resource-visibility';
import { addMoney, toDecimal, type MoneyInput } from '@/lib/money';
import { effectiveReceiptAmount, isReceiptIncludedInOrderBalance } from '@/lib/order-balance';
import { receiptBalanceSelect } from '@/lib/prepayments/balance-select';
import { activeSettlements, rounding } from '@/lib/settlement/balance';
import { sharedGenerationSchema } from '@/lib/prepayments/shared-contract';
import { generationRequestSchema, identity } from '@/lib/prepayments/contract';
import { invoicePayloadHash, parseInvoiceGeneration } from './mucont-invoice-contract';
import type { CurrentUser } from '@/lib/request-auth';

const traceKey = z.strictObject({ invoiceBatchId: identity, billingGroupId: identity,
  generationId: identity, publicationSequence: z.number().int().positive() });

function cents(amount: MoneyInput) {
  const value = toDecimal(amount).times(100);
  if (!value.isInteger() || !Number.isSafeInteger(value.toNumber())) throw new Error('Unrepresentable amount');
  return value.toNumber();
}

// Internal only. A delivery credential is not a delegated Ledger session.
export async function readGroupFinance(user: CurrentUser | null, input: unknown) {
  if (!user?.id || user.ledgerAccess === false) return { status: 'forbidden' } as const;
  const parsed = traceKey.safeParse(input);
  if (!parsed.success) return { status: 'unavailable' } as const;
  const key = parsed.data;
  const { invoiceBatchId, billingGroupId, generationId, publicationSequence } = key;
  try {
    return await db.$transaction(async tx => {
      const owners = [...(await getHierarchyScope(user, tx)).ownerVisibleIds];
      if (!owners.length) return { status: 'forbidden' } as const;
      const link = await tx.mucontInvoiceGroup.findUnique({
        where: { invoiceBatchId_billingGroupId: { invoiceBatchId, billingGroupId } },
        select: { invoiceBatchId: true, billingGroupId: true, customerId: true, orderId: true,
          source: { select: { invoiceId: true, generationId: true, publicationSequence: true } } },
      });
      if (!link || link.invoiceBatchId !== invoiceBatchId || link.billingGroupId !== billingGroupId) return { status: 'not_found' } as const;
      const order = await tx.order.findFirst({
        where: { id: link.orderId, ...buildOrderVisibilityWhere(owners, true), invoice: buildInvoiceVisibilityWhere(owners, true) },
        select: { id: true, customerId: true, invoiceId: true, amount: true, canceledAt: true,
          invoice: { select: { canceledAt: true } },
          receipts: { select: { ...receiptBalanceSelect, receiptNo: true } }, settlements: activeSettlements,
          paymentAllocations: { where: { state: 'APPLIED' }, select: {
            amount: true, credit: { select: { invoiceBatchId: true, billingGroupId: true, transfersIn: { select: { id: true }, take: 1 } } },
            funding: { select: { originalOrderId: true, active: true, receipt: { select: { status: true } } } },
          } },
        },
      });
      if (!order) return { status: 'forbidden' } as const;
      if (order.canceledAt || order.invoice.canceledAt || order.invoiceId !== link.source.invoiceId || order.customerId !== link.customerId
        || link.source.generationId !== generationId || link.source.publicationSequence !== publicationSequence) return { status: 'stale' } as const;
      const record = await tx.mucontInvoiceGeneration.findUnique({ where: { generationId } });
      if (!record || record.result !== 'APPLIED' || record.generationId !== generationId || record.invoiceBatchId !== invoiceBatchId
        || record.publicationSequence !== publicationSequence || record.payloadHash !== invoicePayloadHash(record.snapshot)) {
        return { status: 'unavailable' } as const;
      }
      const v2 = generationRequestSchema.safeParse(record.snapshot);
      const v3 = sharedGenerationSchema.safeParse(record.snapshot);
      const generation = v3.success ? v3.data : v2.success ? v2.data : parseInvoiceGeneration(record.snapshot);
      const snapshot = generation.schemaVersion !== 1 ? generation.snapshot : generation;
      const groups = snapshot.customers.filter(row => row.billingGroupId === billingGroupId);
      if (generation.generationId !== generationId || generation.publicationSequence !== publicationSequence
        || snapshot.invoiceBatchId !== invoiceBatchId || groups.length !== 1 || groups[0].muledgerCustomerId !== link.customerId) {
        return { status: 'unavailable' } as const;
      }

      const received: MoneyInput[] = [], prepaid: MoneyInput[] = [], transferred: MoneyInput[] = [];
      for (const row of order.receipts) {
        if (row.funding) continue; // contribution comes exclusively from its allocations
        const target = row.generatedByBalanceTransfer || row.receiptNo?.startsWith('TRANSFER-') ? transferred : received;
        target.push(effectiveReceiptAmount(row).minus(addMoney((row.attributedPayments || []).map(p=>p.amount))));
      }
      for (const { funding, credit, amount } of order.paymentAllocations) {
        if (!funding.active) continue;
        if (!funding.receipt) return { status: 'unavailable' } as const;
        if (!isReceiptIncludedInOrderBalance(funding.receipt.status)) continue;
        if (credit.transfersIn.length) transferred.push(amount);
        else if (funding.originalOrderId === order.id && credit.invoiceBatchId === invoiceBatchId
          && credit.billingGroupId === billingGroupId) received.push(amount);
        else prepaid.push(amount);
      }
      const adjustment = rounding(order);
      const balance = order.amount.minus(addMoney([...received, ...prepaid, ...transferred])).minus(adjustment);
      return { status: 'available', ...key, currency: 'USD', invoiceCents: cents(groups[0].totalAmount),
        receivableCents: cents(order.amount), prepaymentCents: cents(addMoney(prepaid)), receivedCents: cents(addMoney(received)),
        transferredCents: cents(addMoney(transferred)), outstandingCents: cents(balance),
        ...(!adjustment.isZero() && {roundingAdjustmentCents:cents(adjustment)}) } as const;
    }, { isolationLevel: 'RepeatableRead' });
  } catch {
    return { status: 'unavailable' } as const;
  }
}
