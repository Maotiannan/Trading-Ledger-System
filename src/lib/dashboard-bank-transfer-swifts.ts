import { Prisma, SwiftStatus } from '@prisma/client';
import { db } from '@/lib/db';
import { moneyToNumber } from '@/lib/money';
import type { CurrentUser } from '@/lib/request-auth';
import { buildSwiftVisibilityWhere, getOwnerVisibleIds } from '@/lib/resource-visibility';

const PAGE_SIZE = 20;

export async function getDashboardBankTransferSwifts(currentUser: CurrentUser, requestedPage: number) {
  const ownerIds = await getOwnerVisibleIds(currentUser);
  const where = { ...buildSwiftVisibilityWhere(ownerIds), status: SwiftStatus.Bank_Transfer };

  // Read the full total and the requested page from the same snapshot.
  return db.$transaction(async (tx) => {
    const totals = await tx.swift.aggregate({ where, _count: true, _sum: { amount: true } });
    const totalItems = totals._count;
    const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
    const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? Math.min(requestedPage, totalPages) : 1;
    const rows = totalItems === 0 ? [] : await tx.swift.findMany({
      where,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true, date: true, amount: true, senderName: true, status: true,
        hasError: true, errorMessage: true, imageUrl: true, imageName: true,
      },
    });
    return {
      items: rows.map(row => ({
        ...row,
        date: row.date?.toISOString() ?? null,
        amount: moneyToNumber(row.amount),
      })),
      totalAmount: moneyToNumber(totals._sum.amount),
      pagination: { page, pageSize: PAGE_SIZE, totalItems, totalPages },
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export type DashboardBankTransferSwifts = Awaited<ReturnType<typeof getDashboardBankTransferSwifts>>;
