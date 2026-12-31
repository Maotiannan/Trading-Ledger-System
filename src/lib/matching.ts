import { createApiError } from '@/lib/api-error';
import { db } from '@/lib/db';
import { ReceiptStatus } from '@prisma/client';
import { serializeOrderTokens } from '@/lib/tokenizer';
import { buildOrderNoWithAliases, normalizeOrderNo } from '@/lib/order-alias';
import { findOrderIdByNoOrAlias, mapOrderIdsByOrderNosWithExecutor, syncOrderAliases } from '@/lib/order-alias-db';
import { formatUsdAmount } from '@/lib/display-format';
import type { DbTransactionClient } from '@/lib/transaction';
import { activeSettlements, businessBalance } from './settlement/balance';
import { calculateLiveOrderBalance, updateOrderBalance as persistOrderBalance } from '@/lib/order-balance-service';
import { orderMatchingWhere, receiptMatchingWhere, systemOrderConflict } from '@/lib/ledger-matching-scope';
import { effectiveReceiptAmount } from '@/lib/order-balance';
import { receiptTransferAmountSelect } from '@/lib/prepayments/balance-select';

type MatchingWriteClient = Pick<DbTransactionClient, 'invoice' | 'order' | 'receipt' | 'systemSetting'>;

export type FindMatchingReceiptOptions = {
  rejectAmbiguousRelocation?: boolean;
  statuses?: ReceiptStatus[];
  requireAmountTolerance?: boolean;
};

// 确保DEPOSIT_POOL发票池存在
export async function ensureDepositPoolInvoice(userId: string, client: MatchingWriteClient = db): Promise<string> {
  // 查找或创建DEPOSIT_POOL发票
  let invoice = await client.invoice.findFirst({
    where: { invNo: 'DEPOSIT_POOL' }
  });

  if (!invoice) {
    invoice = await client.invoice.create({
      data: {
        invNo: 'DEPOSIT_POOL',
        createdBy: userId
      }
    });
  }

  return invoice.id;
}

// 确保Un_Associated发票池存在（用于自动创建的订单）
export async function ensureSystemPoolInvoice(userId: string, client: MatchingWriteClient = db): Promise<string> {
  // 查找或创建Un_Associated发票
  let invoice = await client.invoice.findFirst({
    where: { invNo: 'Un_Associated' }
  });

  if (!invoice) {
    invoice = await client.invoice.create({
      data: {
        invNo: 'Un_Associated',
        createdBy: userId
      }
    });
  }

  return invoice.id;
}

// A shared pool invoice is only a container. The order stays owned by its creator.
export async function createOrder(orderNo: string, userId: string, client: DbTransactionClient): Promise<string> {
  const { canonicalOrderNo } = buildOrderNoWithAliases(orderNo);
  try {
    const invoiceId = await ensureSystemPoolInvoice(userId, client);
    const created = await client.order.create({
      data: {
        invoiceId,
        orderNo: canonicalOrderNo,
        tokens: serializeOrderTokens(canonicalOrderNo),
        amount: 0,
        orderBalance: 0,
        createdBy: userId,
        needsCustomerFix: true,
      },
    });
    await syncOrderAliases(client, created.id, canonicalOrderNo);
    return created.id;
  } catch (error) {
    return systemOrderConflict(error);
  }
}

export async function findOrCreateOrder(orderNo: string, userId: string, ownerIds: string[], client: DbTransactionClient): Promise<string> {
  const existingId = await findOrderIdByNoOrAlias(orderNo, orderMatchingWhere(ownerIds), client);
  return existingId ?? createOrder(orderNo, userId, client);
}

export async function findMatchingOrder(orderNo: string | null, ownerIds: string[], client: DbTransactionClient | typeof db = db) {
  const where = orderMatchingWhere(ownerIds);
  const id = await findOrderIdByNoOrAlias(orderNo, where, client);
  if (!id) return null;
  const order = await client.order.findFirst({
    where: { id, ...where },
    select: { id: true, orderNo: true, amount: true, orderBalance: true, settlements:activeSettlements, invoice: { select: { invNo: true } } },
  });
  return order ? {
    orderId: order.id,
    orderNo: order.orderNo,
    invoiceNo: order.invoice.invNo,
    amount: Number(order.amount),
    orderBalance: businessBalance(order,order.orderBalance).toNumber(),
  } : null;
}

// 动态规划算法：在数值集合中寻找子集，其和等于目标值
// 用于匹配DETAIL金额与多个RECEIPT金额
export function findSubsetSum(
  target: number,
  candidates: { id: string; amount: number }[]
): string[] | null {
  // 精度处理：乘以100转为整数
  const precision = 100;
  const intTarget = Math.round(target * precision);
  const intCandidates = candidates.map(c => ({
    id: c.id,
    amount: Math.round(c.amount * precision)
  }));

  // 动态规划
  // dp[i] = 达到金额i时选中的receipt ID组合
  const dp: Map<number, string[] | null> = new Map();
  dp.set(0, []);

  for (const candidate of intCandidates) {
    const currentAmounts = Array.from(dp.keys());
    for (const currentAmount of currentAmounts) {
      const newAmount = currentAmount + candidate.amount;
      if (newAmount <= intTarget && !dp.has(newAmount)) {
        const prevSelection = dp.get(currentAmount);
        if (prevSelection !== undefined && prevSelection !== null) {
          dp.set(newAmount, [...prevSelection, candidate.id]);
        }
      }
    }
  }

  const result = dp.get(intTarget);
  return result || null;
}

// 计算ORDER BALANCE
// ORDER BALANCE = AMOUNT - 该ORDER下所有已入业务流程收据金额之和
export async function calculateOrderBalance(orderId: string, client: MatchingWriteClient = db): Promise<number> {
  return calculateLiveOrderBalance(orderId, client);
}

// 更新ORDER BALANCE
export async function updateOrderBalance(orderId: string, client: MatchingWriteClient = db): Promise<void> {
  await persistOrderBalance(orderId, client);
}

// 获取可用的RECEIPT列表（用于DETAIL匹配）
export async function getAvailableReceipts(): Promise<{
  id: string;
  usd: number;
  orderNo: string | null;
  status: ReceiptStatus;
  createdAt: Date;
}[]> {
  const receipts = await db.receipt.findMany({
    where: {
      status: ReceiptStatus.SR_Received
    },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      usd: true,
      orderNo: true,
      status: true,
      createdAt: true,
    }
  });

  return receipts.map((receipt) => ({
    ...receipt,
    usd: Number(receipt.usd),
  }));
}

// 查找匹配的RECEIPT
export async function findMatchingReceipt(
  orderNo: string | null,
  amount: number,
  ownerIds: string[],
  options: FindMatchingReceiptOptions = {},
  client: DbTransactionClient | typeof db = db,
): Promise<string | null> {
  if (!orderNo) return null;
  const normalizedInput = normalizeOrderNo(orderNo);
  if (!normalizedInput) return null;

  const statuses = options.statuses && options.statuses.length > 0
    ? options.statuses
    : [ReceiptStatus.SR_Received];
  const requireAmountTolerance = options.requireAmountTolerance ?? true;
  const toleranceSetting = await client.systemSetting.findUnique({
    where: { key: 'DETAIL_RECEIPT_MATCH_TOLERANCE' },
    select: { value: true },
  });
  const tolerance = Number(toleranceSetting?.value ?? '5');
  const effectiveTolerance = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 5;

  // 严格创建规则要求金额在容差内；编辑规则可放宽金额，只按同一订单/别名组匹配后取金额最接近的收据。
  const minAmount = amount - effectiveTolerance;
  const maxAmount = amount + effectiveTolerance;
  const orderWhere = orderMatchingWhere(ownerIds);
  const targetOrderId = await findOrderIdByNoOrAlias(orderNo, orderWhere, client);
  const candidates = await client.receipt.findMany({
    where: {
      AND: [
        receiptMatchingWhere(ownerIds),
        targetOrderId ? { OR: [{ orderId: targetOrderId }, { orderId: null }] } : { orderId: null },
      ],
      status: { in: statuses },
      ...(requireAmountTolerance ? { OR: [
        { usd: { gte: minAmount, lte: maxAmount } },
        { outgoingBalanceTransfers: { some: { state: 'COMPLETED' } } },
      ] } : {}),
      orderNo: { not: null },
    },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      orderNo: true,
      orderId: true,
      createdAt: true,
      usd: true,
      ...receiptTransferAmountSelect,
    },
  });

  const orderNoMap = targetOrderId
    ? await mapOrderIdsByOrderNosWithExecutor(client, candidates.filter(row => !row.orderId).map(row => row.orderNo), orderWhere)
    : new Map<string, string>();
  const matchedCandidates = candidates.filter((candidate) => {
    const effective = effectiveReceiptAmount(candidate).toNumber();
    if (requireAmountTolerance && (effective < minAmount || effective > maxAmount)
      && !(candidate.outgoingBalanceTransfers?.length && Math.abs(Number(candidate.usd) - amount) <= effectiveTolerance)) return false;
    if (candidate.orderId) return candidate.orderId === targetOrderId;
    const candidateNormalized = normalizeOrderNo(candidate.orderNo);
    if (!candidateNormalized) return false;
    if (targetOrderId) {
      const candidateOrderId = orderNoMap.get(candidateNormalized) || null;
      return candidateOrderId === targetOrderId;
    }
    return candidateNormalized === normalizedInput;
  });
  if (matchedCandidates.length === 0) return null;

  if (targetOrderId && (matchedCandidates.length > 1 || !matchedCandidates[0].orderId) &&
      await client.orderRelocation?.count({where:{orderId:targetOrderId}})) {
    if (options.rejectAmbiguousRelocation) throw createApiError({
      code: 'BAD_REQUEST', status: 400, message: '转移订单收据不唯一，请手选 / Select the exact receipt for this relocated order',
    });
    return null;
  }

  // 同客组内优先金额最接近，若并列取最早创建
  matchedCandidates.sort((a, b) => {
    const diffA = Math.abs(effectiveReceiptAmount(a).toNumber() - amount);
    const diffB = Math.abs(effectiveReceiptAmount(b).toNumber() - amount);
    if (diffA !== diffB) return diffA - diffB;
    return a.createdAt.getTime() - b.createdAt.getTime();
  });

  return matchedCandidates[0].id;
}

// 验证金额容差
// 允许±5的容差，超出需要标红但通过，超出±50则不给通过
export function validateAmountTolerance(
  detailTotal: number,
  swiftAmount: number,
  options: {
    warningTolerance?: number;
    rejectTolerance?: number;
  } = {}
): { valid: boolean; hasWarning: boolean; message: string } {
  const difference = Math.abs(detailTotal - swiftAmount);
  const warningTolerance = options.warningTolerance ?? 5;
  const rejectTolerance = options.rejectTolerance ?? 50;

  if (difference > rejectTolerance) {
    return {
      valid: false,
      hasWarning: true,
      message: `金额差异 ${formatUsdAmount(difference)} 超过允许范围(±${rejectTolerance})，无法通过验证`
    };
  }

  if (difference > warningTolerance) {
    return {
      valid: true,
      hasWarning: true,
      message: `金额差异 ${formatUsdAmount(difference)} 超出正常容差(±${warningTolerance})，已标红但允许通过`
    };
  }

  return {
    valid: true,
    hasWarning: false,
    message: '金额验证通过'
  };
}
