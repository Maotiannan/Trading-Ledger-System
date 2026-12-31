import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { addMoney } from '../money';
import type { DbTransactionClient as Tx } from '../transaction';
import { isReceiptIncludedInOrderBalance } from '../order-balance';
import { readPolicy, type Policy } from './policy';
import { orderClaims, orderFacts, paymentShares, type Claim, type Facts } from './evidence';
import { SYSTEM_POOL_INVOICE_NOS } from '../payment-type-classifier';
import { withinLimits, MAX_TOLERANCE } from './limits';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type Scope = { orders: Set<string>; credits: Set<string> };
export type ChangeSet = {
  add: Prisma.SettlementAdjustmentCreateManyInput[];
  reverse: string[];
};
const creditFacts = {
  id: true,
  customerId: true,
  amount: true,
  fundingId: true,
  funding: {
    select: {
      active: true,
      originalReceiptId: true,
      originalCustomerId: true,
      receivedAmount: true,
      credits: { select: { amount: true } },
      receipt: { select: { id: true, status: true, usd: true, customerId: true, needsCustomerFix: true } },
    },
  },
  allocations: {
    where: { state: { in: ['APPLIED', 'RESERVED'] } },
    select: { id: true, orderId: true, fundingId: true, state: true, amount: true },
  },
} satisfies Prisma.PrepaymentCreditSelect;
type Credit = Prisma.PrepaymentCreditGetPayload<{ select: typeof creditFacts }>;

function creditClaim(row: Credit, verified: Set<string>): Claim | null {
  const r = row.funding.receipt;
  if (
    !row.funding.active ||
    !r ||
    r.id !== row.funding.originalReceiptId ||
    r.needsCustomerFix ||
    !r.usd.eq(row.funding.receivedAmount) ||
    r.customerId !== row.funding.originalCustomerId ||
    !r.usd.eq(addMoney(row.funding.credits.map((c) => c.amount))) ||
    !isReceiptIncludedInOrderBalance(r.status)
  )
    return null;
  const applied = row.allocations.filter((a) => a.state === 'APPLIED');
  if (
    !applied.length ||
    applied.some((a) => !a.orderId || !verified.has(a.id) || a.fundingId !== row.fundingId || !a.amount.gt(0))
  )
    return null;
  const rest = row.amount.minus(addMoney(applied.map((a) => a.amount)));
  if (!rest.gt(0)) return null;
  // Re-rendering a prepayment plan can replace allocation IDs without changing the money.
  const uses = applied.map((a) => [a.orderId!, a.amount.toFixed(2)]).sort();
  return {
    kind: 'CREDIT',
    subjectId: row.id,
    customerId: row.customerId,
    orderId: null,
    creditId: row.id,
    receiptId: r.id,
    amount: rest.negated(),
    basis: { funding: row.fundingId, amount: row.amount.toFixed(2), uses },
  };
}

export async function holds(tx: Tx, orders: Facts[], credits: Credit[], signingId?: string) {
  const orderIds = orders.map((o) => o.id);
  const receipts = [
    ...new Set([
      ...orders.flatMap((o) => [
        ...o.receipts.map((r) => r.id),
        ...o.paymentAllocations.map((a) => a.funding.originalReceiptId),
      ]),
      ...credits.map((c) => c.funding.originalReceiptId),
    ]),
  ];
  const receiptId = { in: receipts };
  const blocks = new Set<string>();
  const frozen = new Set<string>();
  for (const r of await tx.receiptEditRequest.findMany({
    where: { receiptId, status: 'PENDING' },
    select: { receiptId: true },
  }))
    frozen.add(r.receiptId);
  const details = await tx.detailItem.findMany({
    where: { receiptId },
    select: { receiptId: true, detailId: true },
  });
  const pending = await tx.deletionRequest.findMany({
    where: {
      status: 'PENDING',
      OR: [
        { targetType: 'RECEIPT', targetId: receiptId },
        { targetType: 'DETAIL', targetId: { in: details.map((d) => d.detailId) } },
      ],
    },
    select: { targetType: true, targetId: true },
  });
  const detailIds = new Set(pending.filter((p) => p.targetType === 'DETAIL').map((p) => p.targetId));
  for (const p of pending) if (p.targetType === 'RECEIPT') frozen.add(p.targetId);
  if (details.length) {
    for (const p of await tx.detailEditRequest.findMany({
      where: { status: 'PENDING', detailId: { in: details.map((d) => d.detailId) } },
      select: { detailId: true },
    }))
      detailIds.add(p.detailId);
    for (const d of details) if (d.receiptId && detailIds.has(d.detailId)) frozen.add(d.receiptId);
  }
  for (const a of await tx.prepaymentAllocation.findMany({
    where: { state: 'RESERVED', funding: { originalReceiptId: receiptId } },
    select: { funding: { select: { originalReceiptId: true } } },
  }))
    frozen.add(a.funding.originalReceiptId);
  for (const transfer of await tx.balanceTransfer.findMany({
    where: {
      state: { in: ['PENDING_SIGNATURE', 'LEGACY'] },
      OR: [
        { fromOrderId: { in: orderIds } },
        { toOrderId: { in: orderIds } },
        { sourceReceiptId: receiptId },
      ],
    },
    select: { fromOrderId: true, toOrderId: true, sourceReceiptId: true, generatedReceiptId: true },
  })) {
    if (signingId && transfer.generatedReceiptId === signingId) continue;
    blocks.add(transfer.fromOrderId);
    blocks.add(transfer.toOrderId);
    if (transfer.sourceReceiptId) frozen.add(transfer.sourceReceiptId);
  }
  for (const p of await tx.orderRelocationRequest.findMany({
    where: { status: 'PENDING', orderId: { in: orderIds } },
    select: { orderId: true },
  }))
    blocks.add(p.orderId);
  const batches = orders.flatMap((o) => (o.mucontGroup ? [o.mucontGroup.invoiceBatchId] : []));
  const reserved = new Set(
    (batches.length
      ? await tx.prepaymentPlan.findMany({
          where: { invoiceBatchId: { in: batches }, state: 'RESERVED' },
          select: { invoiceBatchId: true },
        })
      : []
    ).map((p) => p.invoiceBatchId),
  );
  for (const o of orders) {
    if (
      o.relocations.some((m) => m.pendingMode) ||
      (o.mucontGroup && reserved.has(o.mucontGroup.invoiceBatchId)) ||
      o.receipts.some((r) => (r.status === 'SIGNING_PENDING' && r.id !== signingId) || frozen.has(r.id)) ||
      o.paymentAllocations.some((a) => a.state === 'RESERVED' || frozen.has(a.funding.originalReceiptId))
    )
      blocks.add(o.id);
  }
  return { blocks, frozen };
}

export async function planAdjustments(
  tx: Tx,
  scope: Scope | null,
  cause: string,
  change?: {
    policy: Policy;
    applies: (branchId: string | null) => boolean;
  },
): Promise<ChangeSet> {
  const add: ChangeSet['add'] = [];
  const reverse: string[] = [];
  if (scope && !scope.orders.size && !scope.credits.size) return { add, reverse };
  const scopedOwners = change
    ? [...change.policy.tree.ancestors.keys()].filter((id) => {
        const rule = change.policy.resolve(id);
        return rule && change.applies(rule.branchId);
      })
    : null;
  // A transferred credit has its own customer, independent of the original funding.
  const scopedCustomers = scopedOwners
    ? (
        await tx.customer.findMany({
          where: { ownerId: { in: scopedOwners } },
          select: { id: true },
        })
      ).map((row) => row.id)
    : null;
  const credits = await tx.prepaymentCredit.findMany({
    where: scope
      ? {
          OR: [
            { id: { in: [...scope.credits] } },
            { allocations: { some: { orderId: { in: [...scope.orders] }, state: 'APPLIED' } } },
          ],
        }
      : {
          allocations: { some: { state: 'APPLIED' } },
          ...(scopedCustomers ? { customerId: { in: scopedCustomers } } : {}),
        },
    select: creditFacts,
  });
  const targets = new Set(scope?.orders);
  for (const c of credits) for (const a of c.allocations) if (a.orderId) targets.add(a.orderId);
  const orders = await tx.order.findMany({
    where: scope
      ? { id: { in: [...targets] } }
      : {
          canceledAt: null,
          OR: [{ receipts: { some: {} } }, { paymentAllocations: { some: { state: 'APPLIED' } } }],
          ...(scopedOwners
            ? {
                AND: [
                  {
                    OR: [
                      { customer: { ownerId: { in: scopedOwners } } },
                      {
                        relocations: {
                          some: { revokedAt: null, customer: { ownerId: { in: scopedOwners } } },
                        },
                      },
                      { id: { in: [...targets] } },
                    ],
                  },
                ],
              }
            : {}),
        },
    select: orderFacts,
  });
  const touchedCredits = [...new Set([...credits.map((c) => c.id), ...(scope?.credits ?? [])])];
  const prior = await tx.settlementAdjustment.findMany({
    where: {
      reversedAt: null,
      ...(scope
        ? {
            OR: [
              { orderId: { in: [...targets] } },
              { creditId: { in: touchedCredits } },
              { kind: { not: 'CREDIT' }, subjectId: { in: [...targets] } },
              { kind: 'CREDIT', subjectId: { in: touchedCredits } },
            ],
          }
        : {}),
    },
    select: { id: true, basisHash: true, activeKey: true, kind: true, subjectId: true },
  });
  const previous = new Map(prior.map((p) => [p.activeKey, p]));
  const claims: Claim[] = [];
  const verified = new Set<string>();
  for (const order of orders) {
    const shares = paymentShares(order);
    if (!shares) continue;
    claims.push(...orderClaims(order, shares));
    if (!SYSTEM_POOL_INVOICE_NOS.has(order.invoice.invNo) && order.amount.gt(0))
      for (const a of order.paymentAllocations) if (a.state === 'APPLIED') verified.add(a.id);
  }
  for (const credit of credits) {
    const claim = creditClaim(credit, verified);
    if (claim) claims.push(claim);
  }
  const candidates: Claim[] = [];
  for (const c of claims) {
    const key = claimKey(c);
    const old = previous.get(key);
    if (old && (!scope || old.basisHash === basisHash(c))) previous.delete(key);
    else if (c.amount.abs().lte(MAX_TOLERANCE)) candidates.push(c);
  }
  // Policy changes can close open items, never reopen an earlier decision.
  if (!change && scope) for (const p of previous.values()) reverse.push(p.id);
  if (!candidates.length) return { add, reverse };
  const creditIds = new Set(candidates.map((c) => c.creditId));
  const checkCredits = credits.filter((c) => creditIds.has(c.id));
  const orderIds = new Set(candidates.map((c) => c.orderId));
  for (const c of checkCredits) for (const a of c.allocations) orderIds.add(a.orderId);
  const { blocks, frozen } = await holds(
    tx,
    orders.filter((o) => orderIds.has(o.id)),
    checkCredits,
  );
  const creditBlocks = new Set(
    checkCredits
      .filter((c) => c.allocations.some((a) => !a.orderId || blocks.has(a.orderId) || a.state === 'RESERVED'))
      .map((c) => c.id),
  );
  const policy = change?.policy ?? (await readPolicy(tx));
  const owners = new Map(
    (
      await tx.customer.findMany({
        where: { id: { in: [...new Set(candidates.map((c) => c.customerId))] } },
        select: { id: true, ownerId: true },
      })
    ).map((c) => [c.id, c.ownerId]),
  );
  for (const c of candidates) {
    const owner = owners.get(c.customerId);
    const rule = owner && policy.resolve(owner);
    if (
      !rule ||
      (change && !change.applies(rule.branchId)) ||
      !withinLimits(c.amount.toNumber(), rule) ||
      frozen.has(c.receiptId) ||
      (c.orderId && blocks.has(c.orderId)) ||
      (c.creditId && creditBlocks.has(c.creditId))
    )
      continue;
    add.push({ ...c, ...rule, cause, activeKey: claimKey(c), basisHash: basisHash(c) });
  }
  add.sort((a, b) => a.activeKey!.localeCompare(b.activeKey!));
  return { add, reverse };
}

function claimKey(c: Claim) {
  return digest([
    c.kind,
    c.subjectId,
    c.customerId,
    c.kind === 'LEGACY' || c.kind === 'EXCESS' ? c.receiptId : null,
  ]);
}
function basisHash(c: Claim) {
  return digest([c.receiptId, c.amount.toFixed(2), c.basis]);
}

export function summarize(changes: ChangeSet) {
  return {
    count: changes.add.length,
    shortfall: addMoney(changes.add.filter((c) => Number(c.amount) > 0).map((c) => String(c.amount))).toFixed(
      2,
    ),
    excess: addMoney(changes.add.filter((c) => Number(c.amount) < 0).map((c) => String(c.amount)))
      .abs()
      .toFixed(2),
    revision: digest(changes),
  };
}

export async function applyAdjustments(tx: Tx, changes: ChangeSet) {
  if (changes.reverse.length) {
    const closed = await tx.settlementAdjustment.updateMany({
      where: { id: { in: changes.reverse }, reversedAt: null },
      data: { reversedAt: new Date(), activeKey: null },
    });
    if (closed.count !== changes.reverse.length) throw new Error('Settlement revision conflict');
  }
  for (let i = 0; i < changes.add.length; i += 250)
    await tx.settlementAdjustment.createMany({ data: changes.add.slice(i, i + 250) });
}
