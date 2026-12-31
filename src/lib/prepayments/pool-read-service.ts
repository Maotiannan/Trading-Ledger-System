import {activeSettlements,businessBalance,rounding} from '../settlement/balance';
import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import type { CurrentUser } from '@/lib/request-auth';
import { buildOrderVisibilityWhere, buildReceiptVisibilityWhere } from '@/lib/resource-visibility';
import { computeOrderBalanceFromReceipts, effectiveReceiptAmount } from '@/lib/order-balance';
import { receiptTransferAmountSelect } from './balance-select';
import { listPrepaymentCredits } from './transfers';
import { returnHistory } from '../relocation/return-history';
import type { DepositPool, DepositPoolRow } from './pool-types';

const sum = (values: (Prisma.Decimal | string)[]) => values.reduce<Prisma.Decimal>((a, b) => a.plus(b), new Prisma.Decimal(0));

export async function loadDepositPool(user: CurrentUser, ownerIds: string[]): Promise<DepositPool> {
  const credits = await listPrepaymentCredits(user, ownerIds);
  const returns = await returnHistory(credits.credits.map(c=>c.creditId),ownerIds);
  const legacy = await db.order.findMany({ where: { AND: [buildOrderVisibilityWhere(ownerIds),
    { invoice: { invNo: 'DEPOSIT_POOL' } }],
  }, select: { id: true, orderNo: true, amount: true,settlements:activeSettlements, customerMark: true, customer: { select: { mark: true } },
    receipts: { where: { AND: [buildReceiptVisibilityWhere(ownerIds), { funding: null }] },
      select: { id: true, usd: true, status: true, ...receiptTransferAmountSelect },
    }, balanceTransfersFrom: { where: { state: 'PENDING_SIGNATURE' }, select: { amount: true, sourceReceiptId: true } } } });
  const pending = new Set((await db.deletionRequest.findMany({ where: { targetType: 'RECEIPT', status: 'PENDING',
    targetId: { in: legacy.flatMap(o => o.receipts.map(r => r.id)) },
  }, select: { targetId: true } })).map(r => r.targetId));
  const rows: DepositPoolRow[] = credits.credits.map(c => ({ id: `credit:${c.creditId}`, kind: 'CREDIT',
    creditId: c.creditId, orderId: c.sourceOrderId || (!c.transferred ? c.originalOrderId : null), orderNo: c.sourceOrderNo, customerLabel: c.customerLabel,
    returnEvent:returns.get(c.creditId),
    receiptNo: c.receiptNo, roundingAmount: c.roundingAmount, availableAmount: c.availableAmount, usedAmount: c.usedAmount, reservedAmount: c.reservedAmount,
    held: c.held, heldAmount: c.held ? new Prisma.Decimal(c.amount).minus(c.usedAmount).minus(c.reservedAmount).minus(c.roundingAmount || 0).toFixed(2) : '0.00',
    pendingSignature: false, active: c.active, legacyBalance: null }));
  for (const order of legacy) {
    if (!order.receipts.length) continue;
    const visibleIds = new Set(order.receipts.map(r=>r.id));
    const visible = {settlements:order.settlements?.filter(s=>s.receiptId && visibleIds.has(s.receiptId))};
    const settled = new Set(visible.settlements?.map(s=>s.receiptId));
    const balance = businessBalance(visible,computeOrderBalanceFromReceipts({ amount: order.amount, receipts: order.receipts })).toNumber();
    const remaining = Prisma.Decimal.max(0, -balance);
    const reserved = Prisma.Decimal.min(remaining, sum((order.balanceTransfersFrom || []).map(row => row.amount)));
    const blocked = sum(order.receipts.filter(r => !settled.has(r.id) && pending.has(r.id) && r.status !== 'SIGNING_PENDING').map(effectiveReceiptAmount));
    const held = Prisma.Decimal.min(remaining.minus(reserved), blocked);
    rows.push({ id: `legacy:${order.id}`, kind: 'LEGACY', orderId: order.id, orderNo: order.orderNo,
      customerLabel: (order.customer ? order.customer.mark : order.customerMark) || '-', creditId: null, receiptNo: null,
      roundingAmount: rounding(visible).negated().toFixed(2), availableAmount: remaining.minus(held).minus(reserved).toFixed(2), usedAmount: Prisma.Decimal.max(0, order.amount).toFixed(2),
      reservedAmount: reserved.toFixed(2), held: held.gt(0), heldAmount: held.toFixed(2),
      pendingSignature: reserved.gt(0) || order.receipts.some(r => r.status === 'SIGNING_PENDING'), active: true, legacyBalance: balance });
  }
  return { rows, availableTotal: sum(rows.map(r => r.availableAmount)).toFixed(2),
    reservedTotal: sum(rows.map(r => r.reservedAmount)).toFixed(2), heldTotal: sum(rows.map(r => r.heldAmount)).toFixed(2) };
}
