import type { Prisma } from '@prisma/client';
import { addMoney } from '../money';
import { rounding, type Adjustments } from '../settlement/balance';
import { withinLimits, type Limits } from '../settlement/limits';
import { readPolicy } from '../settlement/policy';
import type { DbTransactionClient as Tx } from '../transaction';
import type { Move } from './portions';

export async function relocationRules(tx: Tx, source: string | null, target: string | null) {
  const policy = await readPolicy(tx);
  return { source: source ? policy.resolve(source) : null, target: target ? policy.resolve(target) : null };
}

// Forecast only a changed liability. An untouched lot keeps its recorded decision.
export function projectedDue(face: Prisma.Decimal, paid: Prisma.Decimal, rule: Limits | null) {
  const due = face.minus(paid);
  return face.gt(0) && paid.gt(0) && rule && withinLimits(due.toNumber(), rule) ? due.minus(due) : due;
}

export function lotDue(order: Adjustments, move: Move) {
  const paid = addMoney(move.payments.map((p) => p.amount));
  const raw = move.amount.minus(paid);
  const delta = rounding(order, move.customerId, move.id);
  return { paid, due: delta.eq(raw) ? raw.minus(delta) : raw };
}
