import type { CurrentUser } from '@/lib/request-auth';
import { createApiError } from '@/lib/api-error';
import { requireWholeInvoice } from '@/lib/integrations/mucont-invoice-service';
import { renameInvoiceNumber, validateInvoiceNumber } from '@/lib/invoice-number';
import { buildInvoiceVisibilityWhere } from '@/lib/resource-visibility';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import { type DbTransactionClient, runInTransaction, runFinancialTransaction } from '@/lib/transaction';
import { recordAuditEventInTransaction } from '@/lib/audit';

type AliasEdit = { alias: unknown; expectedAlias: unknown };

async function saveAlias(tx: DbTransactionClient, user: CurrentUser, invoiceId: string, expectedInvNo: string, edit: AliasEdit) {
  if (typeof edit.alias !== 'string' || edit.alias.length > 100 || /[\x00-\x1f\x7f]/.test(edit.alias)
      || (edit.expectedAlias !== null && typeof edit.expectedAlias !== 'string')) {
    throw createApiError({ code: 'BAD_REQUEST', status: 400, message: 'Invalid invoice alias.' });
  }
  const alias = edit.alias.trim() || null;
  // Compare the exact baseline under lock, including case-only edits on CI collations.
  await tx.$queryRaw`SELECT id FROM Invoice WHERE id = ${invoiceId} FOR UPDATE`;
  const scope = await getHierarchyScope(user, tx);
  const where = { id: invoiceId, ...buildInvoiceVisibilityWhere([...scope.ownerVisibleIds]) };
  const invoice = await tx.invoice.findFirst({ where, select: { invNo: true, alias: true } });
  if (!invoice) throw createApiError({ code: 'RESOURCE_NOT_FOUND', status: 404, message: '账单不存在' });
  validateInvoiceNumber(invoice.invNo);
  const conflict = () => createApiError({ code: 'CONFLICT', status: 409, message: 'Invoice number or alias has changed. Refresh before editing.' });
  if (invoice.invNo !== expectedInvNo || invoice.alias !== edit.expectedAlias) throw conflict();
  if (invoice.alias !== alias) {
    const updated = await tx.invoice.updateMany({
      where: { ...where, invNo: expectedInvNo, alias: invoice.alias }, data: { alias },
    });
    if (updated.count !== 1) throw conflict();
    await recordAuditEventInTransaction(tx, {
      action: 'INVOICE_ALIAS_UPDATED', actorId: user.id, targetType: 'INVOICE', targetId: invoiceId,
      metadata: { before: { alias: invoice.alias }, after: { alias } },
    });
  }
  return { data: { id: invoiceId, alias } };
}

export function updateInvoiceAlias(user: CurrentUser, invoiceId: string, expectedInvNo: string, edit: AliasEdit) {
  return runInTransaction(tx => saveAlias(tx, user, invoiceId, expectedInvNo, edit));
}

export async function renameInvoiceRecord(user: CurrentUser, input: {
  invoiceId: unknown; expectedInvNo: unknown; invNo: unknown; aliasEdit?: AliasEdit;
}) {
  if (user.role !== 'ADMIN') throw createApiError({ code: 'FORBIDDEN', status: 403, message: 'Administrator permission required.' });
  const invNo = validateInvoiceNumber(input.invNo);
  if (typeof input.invoiceId !== 'string' || !input.invoiceId.trim()
    || typeof input.expectedInvNo !== 'string' || !input.expectedInvNo.trim()) {
    throw createApiError({ code: 'BAD_REQUEST', status: 400, message: 'Invoice ID and current invoice number are required.' });
  }
  const invoiceId = input.invoiceId;
  return runFinancialTransaction(async tx => {
    const invoice = await requireWholeInvoice(user, invoiceId, true, tx);
    validateInvoiceNumber(invoice.invNo);
    if (invoice.invNo !== input.expectedInvNo) {
      throw createApiError({ code: 'CONFLICT', status: 409, message: 'Invoice number has changed. Refresh before editing.' });
    }
    if (invoice.mucontSource && await tx.prepaymentPlan.findFirst({
      where: { invoiceBatchId: invoice.mucontSource.invoiceBatchId, state: 'RESERVED' }, select: { id: true },
    })) {
      throw createApiError({ code: 'CONFLICT', status: 409, message: 'Complete or cancel the pending invoice generation before editing locally.' });
    }
    if (input.aliasEdit) await saveAlias(tx, user, invoiceId, invoice.invNo, input.aliasEdit);
    const result = await renameInvoiceNumber(tx, invoice, invNo);
    if (result.changed) await recordAuditEventInTransaction(tx, {
      action: 'INVOICE_RENAMED', actorId: user.id, targetType: 'INVOICE', targetId: invoice.id,
      metadata: { before: { invNo: invoice.invNo }, after: { invNo }, receiptCount: result.receiptCount,
        invoiceBatchId: invoice.mucontSource?.invoiceBatchId ?? null },
    });
    return { data: { id: invoice.id, invNo, ...result } };
  });
}
