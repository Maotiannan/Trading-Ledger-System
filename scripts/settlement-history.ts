// Offline only. Run in the pinned image, with writers drained and a verified recovery point.
// Never log a Prisma error object here: it can contain statement text and connection details.
import { PrismaClient } from '@prisma/client';
import { applyAdjustments, digest, planAdjustments, summarize } from '../src/lib/settlement/reconcile';
import { version } from '../package.json';

const [mode, approval, ...extra] = process.argv.slice(2);
let stage = 'arguments';
async function run() {
  if (
    !process.env.DATABASE_URL ||
    extra.length ||
    !((mode === 'preview' && !approval) || (mode === 'apply' && /^[a-f0-9]{64}$/.test(approval || '')))
  )
    throw Error();
  const db = new PrismaClient({ log: [] });
  try {
    const result = await db.$transaction(
      async (tx) => {
        stage = 'lock';
        const lock = await tx.$queryRaw<
          Array<{ id: string }>
        >`SELECT id FROM PrepaymentMutex WHERE id='ledger' FOR UPDATE`;
        if (lock.length !== 1) throw Error();
        stage = 'plan';
        const plan = await planAdjustments(tx, null, 'HISTORY');
        if (plan.reverse.length) throw Error();
        const impact = summarize(plan);
        const before = await tx.settlementAdjustment.count();
        const revision = digest({ scope: 'settlement-history/v1', version, before, impact });
        const sourceCounts = Object.fromEntries(
          ['ORDER', 'CREDIT', 'LEGACY', 'EXCESS'].map((k) => [
            k,
            plan.add.filter((c) => c.kind === k).length,
          ]),
        );
        if (mode === 'apply') {
          stage = 'approve';
          if (approval !== revision) throw Error();
          stage = 'write';
          await applyAdjustments(tx, plan);
          stage = 'verify';
          const after = await tx.settlementAdjustment.count();
          if (after !== before + impact.count || (await planAdjustments(tx, null, 'HISTORY')).add.length)
            throw Error();
        }
        stage = 'commit';
        return {
          version,
          mode,
          before,
          ...impact,
          sourceCounts,
          revision,
          inserted: mode === 'apply' ? impact.count : 0,
        };
      },
      { isolationLevel: 'Serializable', timeout: 90000, maxWait: 5000 },
    );
    console.log(JSON.stringify(result));
  } finally {
    await db.$disconnect();
  }
}
run().catch(() => {
  console.error(JSON.stringify({ error: 'SETTLEMENT_HISTORY_REFUSED', stage }));
  process.exitCode = 1;
});
