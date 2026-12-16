import { UserRole } from '@prisma/client';
import { db } from '@/lib/db';
import { type DbTransactionClient } from '@/lib/transaction';
import { buildInvoiceVisibilityWhere, buildOrderVisibilityWhere } from '@/lib/resource-visibility';
import { getHierarchyScope } from '@/lib/user-hierarchy';
import type { CurrentUser } from '@/lib/request-auth';
import { invoiceConflict, invoicePayloadHash, MucontInvoiceError } from './mucont-invoice-contract';

type Tx = DbTransactionClient;
export const invoiceRevisionInclude = { orders: { orderBy: { id: 'asc' as const } }, mucontSource: true };
export function invoiceRevision(invoice: {
  id: string; invNo: string; createdBy: string; managedById?: string | null;
  orders: Array<{ id: string; orderNo: string; amount: unknown; customerId: string | null; createdBy: string | null; managedById?: string | null }>;
  mucontSource?: { publicationSequence: number; generationId: string | null } | null;
}) {
  // Source metadata reads and balance cache repairs must not cause false edit conflicts.
  return invoicePayloadHash({
    id: invoice.id, invNo: invoice.invNo, owner: invoice.managedById || invoice.createdBy,
    sequence: invoice.mucontSource?.publicationSequence, generation: invoice.mucontSource?.generationId,
    orders: [...invoice.orders].sort((a, b) => a.id.localeCompare(b.id)).map((row) => ({
      id: row.id, orderNo: row.orderNo, amount: String(row.amount), customerId: row.customerId,
      owner: row.managedById || row.createdBy,
    })),
  });
}

export async function requireWholeInvoice(user: CurrentUser, invoiceId: string, write = false, tx: Tx = db) {
  if (write && user.role !== UserRole.ADMIN) throw new MucontInvoiceError(403, 'FORBIDDEN', 'Administrator permission required.');
  const scope = await getHierarchyScope(user, tx);
  const owners = [...scope.ownerVisibleIds];
  const invoice = await tx.invoice.findFirst({
    where: { id: invoiceId, ...buildInvoiceVisibilityWhere(owners, true) }, include: invoiceRevisionInclude,
  });
  if (!invoice) throw new MucontInvoiceError(404, 'INVOICE_NOT_FOUND', 'Invoice is not available.');
  if (write && invoice.canceledAt && invoice.invNo.startsWith('__cancelled__')) invoiceConflict('Invoice has been cancelled.');
  const visible = await tx.order.count({ where: { invoiceId, ...buildOrderVisibilityWhere(owners, true) } });
  if (visible !== invoice.orders.length) throw new MucontInvoiceError(403, 'PARTIAL_INVOICE_SCOPE', 'Full invoice access is required.');
  return invoice;
}

export async function writeAliases(tx: Tx, orderId: string, aliases: string[], fundingPools: string[] = []) {
  const occupiedOrder = await tx.order.findFirst({ where: { billingKey: '', canceledAt: null, id: { notIn: [orderId, ...fundingPools] }, orderNo: { in: aliases } } });
  if (occupiedOrder) invoiceConflict('A displayed ORDER NO is already used by another financial order.');
  if (fundingPools.length) await tx.orderAlias.deleteMany({ where: { orderId: { in: fundingPools }, aliasNo: { in: aliases } } });
  const occupied = await tx.orderAlias.findFirst({ where: { aliasNo: { in: aliases }, orderId: { not: orderId } } });
  if (occupied) invoiceConflict('An ORDER NO alias is already linked to a different financial order.');
  await tx.orderAlias.deleteMany({ where: { orderId } });
  await tx.orderAlias.createMany({ data: [...new Set(aliases)].map((aliasNo) => ({ aliasNo, orderId })) });
}
