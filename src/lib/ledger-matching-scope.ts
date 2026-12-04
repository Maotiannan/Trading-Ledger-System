import { Prisma } from '@prisma/client';
import { createApiError } from '@/lib/api-error';
import { lockOrderBalances } from '@/lib/order-balance-lock';
import { buildOrderVisibilityWhere, managedOwnershipWhere } from '@/lib/resource-visibility';
import type { DbTransactionClient } from '@/lib/transaction';

function customerScope(ownerIds: string[]) {
  return [{ customerId: null }, { customer: { ownerId: { in: ownerIds } } }];
}

// A write may use the normal order hierarchy, but may not replace a customer
// belonging to another branch, even on a legacy order owned by this account.
export function orderMatchingWhere(ownerIds: string[]): Prisma.OrderWhereInput {
  return { AND: [buildOrderVisibilityWhere(ownerIds), { OR: customerScope(ownerIds) }] };
}

export function receiptMatchingWhere(ownerIds: string[]): Prisma.ReceiptWhereInput {
  return { AND: [
    managedOwnershipWhere(ownerIds),
    { OR: customerScope(ownerIds) },
    { OR: [{ orderId: null }, { order: orderMatchingWhere(ownerIds) }] },
  ] };
}

function outsideScope() {
  return createApiError({ code: 'FORBIDDEN', status: 403, message: '关联记录不在当前管理范围，请刷新后重试' });
}

export async function lockMatchingCustomer(tx: DbTransactionClient, ownerIds: string[], id: string | null) {
  if (!id) return;
  const rows = await tx.$queryRaw<{ ownerId: string | null }[]>(
    Prisma.sql`SELECT ownerId FROM Customer WHERE id = ${id} FOR UPDATE`,
  );
  if (!rows[0]?.ownerId || !ownerIds.includes(rows[0].ownerId)) throw outsideScope();
}

export async function lockMatchingOrder(tx: DbTransactionClient, ownerIds: string[], id: string) {
  await lockOrderBalances(tx, [id]);
  const order = await tx.order.findFirst({ where: { id, ...orderMatchingWhere(ownerIds) }, select: { customerId: true } });
  if (!order) throw outsideScope();
  await lockMatchingCustomer(tx, ownerIds, order.customerId);
}

export function systemOrderConflict(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
    throw createApiError({ code: 'CONFLICT', status: 409, message: '无法为该单号创建待匹配订单，请核对单号或联系管理员' });
  }
  throw error;
}
