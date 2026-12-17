import { db } from '@/lib/db';
import { Prisma } from '@prisma/client';
import { serializeOrderTokens } from '@/lib/tokenizer';
import { deriveOrderGroupKey } from '@/lib/order-group';
import { buildOrderNoWithAliases, canonicalizeOrderNo, isCompositeOrderNo, normalizeOrderNo, splitCompositeOrderNo } from '@/lib/order-alias';
import { buildCompositeOrderLookupCandidates } from '@/lib/order-name-kernel';
import { addMoney, moneyToNumber } from '@/lib/money';
import { updateOrderBalance } from '@/lib/order-balance-service';
import { runFinancialTransaction } from '@/lib/transaction';
import { lockOrderBalances } from '@/lib/order-balance-lock';
import { createApiError } from '@/lib/api-error';

type DbExecutor = Prisma.TransactionClient | typeof db;

function ambiguousOrder(): never {
  throw createApiError({code:'CONFLICT', status:409, message:'单号对应多笔财务订单，请核对账单及客户后再处理'});
}

async function findFirstOrderMatch(
  executor: DbExecutor,
  args: NonNullable<Parameters<typeof db.order.findFirst>[0]>
): Promise<{ id: string; paymentAllocationMode?: boolean; invoice?: { invNo: string } } | null> {
  const orderDelegate = (executor as DbExecutor & {
    order?: {
      findFirst?: typeof db.order.findFirst;
      findMany?: typeof db.order.findMany;
    };
  }).order;

  if (orderDelegate?.findMany) {
    const rows = await orderDelegate.findMany({
      where: args.where,
      select: args.select,
      take: 2,
    } as Parameters<typeof db.order.findMany>[0]);
    if (rows.length > 1) ambiguousOrder();
    return rows[0] ?? null;
  }

  return orderDelegate?.findFirst?.(args) ?? null;
}

export async function findOrderIdByNoOrAliasWithExecutor(
  executor: DbExecutor,
  orderNo: string | null | undefined,
  orderWhere?: Prisma.OrderWhereInput
): Promise<string | null> {
  orderWhere = { ...orderWhere, canceledAt: null };
  const raw = (orderNo || '').trim();
  if (!raw) return null;
  const candidates = buildCompositeOrderLookupCandidates(raw);

  // Match the complete identifier before aliases or individual composite segments.
  const fullOrderNos = Array.from(new Set([raw, canonicalizeOrderNo(raw)]));
  const orderMatch = fullOrderNos.length > 0
    ? await findFirstOrderMatch(executor, {
        where: {
          AND: [
            ...(orderWhere ? [orderWhere] : []),
            {
              orderNo: fullOrderNos.length === 1
                ? { equals: fullOrderNos[0] }
                : { in: fullOrderNos },
            },
          ],
        },
        select: { id: true, paymentAllocationMode: true, invoice: { select: { invNo: true } } },
      })
    : null;
  // Combined invoices retain funding pools for lineage. Prefer their verified
  // invoice alias, while still accepting a pool that has not yet been invoiced.
  const isFundingPool = ['DEPOSIT_POOL', 'Un_Associated'].includes(orderMatch?.invoice?.invNo || '');
  if (orderMatch?.id && !isFundingPool) return orderMatch.id;

  const aliasDelegate = (executor as DbExecutor & { orderAlias?: { findFirst?: typeof db.orderAlias.findFirst; findMany?: typeof db.orderAlias.findMany } }).orderAlias;

  const aliasMatch = candidates.normalizedOrderNos.length > 0 && aliasDelegate?.findFirst
    ? await aliasDelegate.findFirst({
        where: {
          aliasNo: candidates.normalizedOrderNos.length === 1
            ? candidates.normalizedOrderNos[0]
            : { in: candidates.normalizedOrderNos },
          ...(orderWhere ? { order: orderWhere } : {}),
        },
        select: { orderId: true },
      })
    : null;
  if (aliasMatch) return aliasMatch.orderId;
  if (orderMatch?.id) return orderMatch.id;

  if (candidates.exactOrderNos.length === 0) return null;

  const compositeFallback = await executor.order.findMany({
    where: {
      AND: [
        ...(orderWhere ? [orderWhere] : []),
        {
          OR: candidates.exactOrderNos.map((row) => ({ orderNo: { contains: row } })),
        },
      ],
    },
    select: { id: true, orderNo: true },
  });

  let exactSegment: string | null = null;
  for (const row of compositeFallback) {
    const rowSegments = splitCompositeOrderNo(row.orderNo).map((part) => normalizeOrderNo(part));
    if (rowSegments.some((segment) => candidates.normalizedOrderNos.includes(segment))) {
      if (exactSegment) ambiguousOrder();
      exactSegment = row.id;
    }
  }

  return exactSegment;
}

export async function findOrderIdByNoOrAlias(
  orderNo: string | null | undefined,
  orderWhere?: Prisma.OrderWhereInput,
  executor: DbExecutor = db,
): Promise<string | null> {
  return findOrderIdByNoOrAliasWithExecutor(executor, orderNo, orderWhere);
}

export async function mapOrderIdsByOrderNosWithExecutor(
  executor: DbExecutor,
  orderNos: Array<string | null | undefined>,
  orderWhere?: Prisma.OrderWhereInput
): Promise<Map<string, string>> {
  orderWhere = { ...orderWhere, canceledAt: null };
  const normalizedOrderNos = Array.from(new Set(orderNos.map((value) => normalizeOrderNo(value)).filter(Boolean)));
  const mapped = new Map<string, string>();
  if (normalizedOrderNos.length === 0) return mapped;

  const orderRows = await executor.order.findMany({
    where: { AND: [...(orderWhere ? [orderWhere] : []), { orderNo: { in: normalizedOrderNos } }] },
    select: { id: true, orderNo: true, paymentAllocationMode: true, invoice: { select: { invNo: true } } },
  });
  for (const row of orderRows) {
    const key = normalizeOrderNo(row.orderNo);
    if (mapped.has(key)) ambiguousOrder();
    mapped.set(key, row.id);
  }

  const fundingPools = new Set(orderRows.filter(row => ['DEPOSIT_POOL', 'Un_Associated'].includes(row.invoice?.invNo || '')).map(row => normalizeOrderNo(row.orderNo)));
  const unresolved = normalizedOrderNos.filter(value => !mapped.has(value) || fundingPools.has(value));
  const aliasDelegate = (executor as DbExecutor & { orderAlias?: { findMany?: typeof db.orderAlias.findMany } }).orderAlias;
  if (unresolved.length && aliasDelegate?.findMany) {
    const aliasRows = await aliasDelegate.findMany({
      where: { aliasNo: { in: unresolved }, ...(orderWhere ? { order: orderWhere } : {}) },
      select: { aliasNo: true, orderId: true },
    });
    for (const row of aliasRows) if (!mapped.has(row.aliasNo) || fundingPools.has(row.aliasNo)) mapped.set(row.aliasNo, row.orderId);
  }

  return mapped;
}

export async function mapOrderIdsByOrderNos(
  orderNos: Array<string | null | undefined>,
  orderWhere?: Prisma.OrderWhereInput
): Promise<Map<string, string>> {
  return mapOrderIdsByOrderNosWithExecutor(db, orderNos, orderWhere);
}

export async function syncOrderAliases(tx: DbExecutor, orderId: string, orderNo: string): Promise<number> {
  const aliasNos = buildOrderNoWithAliases(orderNo).aliasNos;
  return syncOrderAliasesByAliasNos(tx, orderId, aliasNos);
}

export async function syncOrderAliasesByAliasNos(tx: DbExecutor, orderId: string, aliasNos: string[]): Promise<number> {
  await tx.orderAlias.deleteMany({ where: { orderId } });
  const normalized = Array.from(new Set(aliasNos.map((value) => normalizeOrderNo(value)).filter(Boolean)));
  if (normalized.length === 0) return 0;
  const created = await tx.orderAlias.createMany({
    data: normalized.map((aliasNo) => ({ orderId, aliasNo })),
    skipDuplicates: true,
  });
  return created.count;
}

async function refreshOrderBalance(tx: DbExecutor, orderId: string): Promise<void> {
  await updateOrderBalance(orderId, tx);
}

export async function consolidateGroupedOrders(params?: {
  orderWhere?: Prisma.OrderWhereInput;
  invoiceIds?: string[];
  skipSystemPool?: boolean;
}): Promise<{ mergedGroups: number; mergedOrders: number; createdGroups: number; syncedAliases: number }> {
  const { orderWhere, invoiceIds, skipSystemPool = true } = params || {};

  const baseWhere: Prisma.OrderWhereInput = {
    AND: [
      { mucontGroup: null, canceledAt: null },
      ...(orderWhere ? [orderWhere] : []),
      ...(invoiceIds && invoiceIds.length > 0 ? [{ invoiceId: { in: invoiceIds } }] : []),
      ...(skipSystemPool
        ? [{ invoice: { invNo: { notIn: ['Un_Associated', 'DEPOSIT_POOL'] } } }]
        : []),
    ],
  };

  const orders = await db.order.findMany({
    where: baseWhere,
    include: {
      invoice: { select: { id: true, createdBy: true } },
    },
    orderBy: [{ invoiceId: 'asc' }, { createdAt: 'asc' }],
  });

  if (orders.length === 0) {
    return { mergedGroups: 0, mergedOrders: 0, createdGroups: 0, syncedAliases: 0 };
  }

  const orderIds = orders.map((row) => row.id);
  const aliasRows = await db.orderAlias.findMany({
    where: { orderId: { in: orderIds } },
    select: { orderId: true, aliasNo: true },
  });
  const aliasMap = new Map<string, string[]>();
  for (const row of aliasRows) {
    if (!aliasMap.has(row.orderId)) aliasMap.set(row.orderId, []);
    aliasMap.get(row.orderId)!.push(row.aliasNo);
  }

  const bucket = new Map<string, typeof orders>();
  for (const row of orders) {
    const groupKey = deriveOrderGroupKey(row.orderNo);
    if (!groupKey) continue;
    // A reissued line may share a display prefix with a different customer's
    // remaining line. Neither custody nor customer can be chosen by row order.
    const key = JSON.stringify([row.invoiceId, groupKey, row.customerId, row.managedById ?? row.createdBy ?? row.invoice.createdBy]);
    if (!bucket.has(key)) bucket.set(key, []);
    bucket.get(key)!.push(row);
  }

  let mergedGroups = 0;
  let mergedOrders = 0;
  let createdGroups = 0;
  let syncedAliases = 0;

  for (const rows of bucket.values()) {
    const distinctOrderNos = new Set(rows.map((row) => normalizeOrderNo(row.orderNo)));
    if (distinctOrderNos.size <= 1) continue;

    const allParts = Array.from(
      new Set(
        rows.flatMap((row) => {
          if (isCompositeOrderNo(row.orderNo)) {
            return splitCompositeOrderNo(row.orderNo).map((part) => normalizeOrderNo(part));
          }
          return [normalizeOrderNo(row.orderNo)];
        }).filter(Boolean)
      )
    ).sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));

    if (allParts.length <= 1) continue;

    const canonicalOrderNo = allParts.join('/');
    const preferred = rows.find((row) => row.customerId && !row.needsCustomerFix) || rows[0];
    const existingComposite = rows.find((row) => isCompositeOrderNo(row.orderNo));

    await runFinancialTransaction(async (tx) => {
      await lockOrderBalances(tx, rows.map((row) => row.id));
      const currentRows = await tx.order.findMany({ where: { AND: [baseWhere, { id: { in: rows.map((row) => row.id) } }] }, select: { id: true, updatedAt: true } });
      if (currentRows.length !== rows.length || currentRows.some((current) =>
        current.updatedAt.getTime() !== rows.find((row) => row.id === current.id)?.updatedAt.getTime())) {
        throw createApiError({ code: 'CONFLICT', status: 409, message: '订单已变化，请重新匹配' });
      }
      let targetId: string;
      if (existingComposite) {
        targetId = existingComposite.id;
        if (normalizeOrderNo(existingComposite.orderNo) !== normalizeOrderNo(canonicalOrderNo)) {
          await tx.order.update({
            where: { id: existingComposite.id },
            data: {
              orderNo: canonicalOrderNo,
              tokens: serializeOrderTokens(canonicalOrderNo),
            },
          });
        }
      } else {
        const created = await tx.order.create({
          data: {
            invoiceId: preferred.invoiceId,
            orderNo: canonicalOrderNo,
            tokens: serializeOrderTokens(canonicalOrderNo),
            amount: moneyToNumber(addMoney(rows.map((row) => row.amount))),
            orderBalance: 0,
            createdBy: preferred.createdBy || preferred.invoice.createdBy,
            customerId: preferred.customerId,
            customerMark: preferred.customerMark,
            customerName: preferred.customerName,
            customerPhone: preferred.customerPhone,
            customerCity: preferred.customerCity,
            needsCustomerFix: preferred.needsCustomerFix,
          },
          select: { id: true },
        });
        targetId = created.id;
      }

      const sources = rows.filter((row) => row.id !== targetId);
      if (sources.length > 0) {
        const incrementAmount = existingComposite
          ? moneyToNumber(addMoney(sources.map((row) => row.amount)))
          : 0;

        if (incrementAmount !== 0) {
          await tx.order.update({
            where: { id: targetId },
            data: { amount: { increment: incrementAmount } },
          });
        }

        for (const source of sources) {
          await tx.receipt.updateMany({
            where: { orderId: source.id },
            data: { orderId: targetId },
          });
          await tx.order.delete({ where: { id: source.id } });
          mergedOrders += 1;
        }
      }

      const inheritedAliases = Array.from(
        new Set(
          rows
            .flatMap((row) => {
              const rowAliases = aliasMap.get(row.id) || [];
              if (rowAliases.length > 0) return rowAliases;
              if (isCompositeOrderNo(row.orderNo)) {
                return splitCompositeOrderNo(row.orderNo).map((part) => normalizeOrderNo(part));
              }
              return [normalizeOrderNo(row.orderNo)];
            })
            .filter(Boolean)
        )
      );

      syncedAliases += await syncOrderAliasesByAliasNos(tx, targetId, inheritedAliases);
      await refreshOrderBalance(tx, targetId);
    });

    mergedGroups += 1;
    if (!existingComposite) {
      createdGroups += 1;
    }
  }

  return { mergedGroups, mergedOrders, createdGroups, syncedAliases };
}
