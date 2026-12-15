import { acceptInvoiceGeneration, previewInvoiceGeneration, type ManualIntent } from '@/lib/integrations/mucont-invoice-service';
import type { CurrentUser } from '@/lib/request-auth';
import { db } from '@/lib/db';
import type { DbTransactionClient } from '@/lib/transaction';
import { generationRequestSchema, generationResponseSchema, conflict } from './contract';
import { applyPlan, validatePlanForApplication, planFundingPools } from './service';
import { authorizeAllocationWrite } from './write-context';

import { sharedGenerationSchema } from './shared-contract';
import { ordinarySources, requireSharedScope } from './shared-scope';

export function parsePrepaymentGeneration(input: unknown, protocol: 2 | 3 = 2) {
  const body = protocol===3 ? sharedGenerationSchema.parse(input) : generationRequestSchema.parse(input);
  const texts = new Map(body.customerSnapshots.map(row => [row.billingGroupId, row.customerSnapshot]));
  if (texts.size !== body.snapshot.customers.length || body.customerSnapshots.length !== texts.size
    || body.snapshot.customers.some(group => !texts.has(group.billingGroupId))) conflict('Customer snapshots must match all billing groups.');
  const legacy = { schemaVersion: 1, source: 'MUCONT', generationId: body.generationId, publicationSequence: body.publicationSequence,
    generatedAt: body.generatedAt, documentVersion: body.documentVersion, ...body.snapshot,
    customers: body.snapshot.customers.map(group => ({ billingGroupId:group.billingGroupId, muledgerCustomerId:group.muledgerCustomerId,
      goodsAmount:group.goodsAmount, adjustmentAmount:group.adjustmentAmount, freightAmount:group.freightAmount,
      totalAmount:group.totalAmount, customerSnapshot: texts.get(group.billingGroupId),
      orderRefs: protocol===2 ? group.orderRefs.map(({sourceOrderNo,displayOrderNo})=>({sourceOrderNo,displayOrderNo})) : [...new Map(group.orderRefs.map(ref => [JSON.stringify([ref.sourceOrderNo,ref.displayOrderNo]), { sourceOrderNo: ref.sourceOrderNo, displayOrderNo: ref.displayOrderNo }])).values()] })) };
  return { body, legacy };
}

export async function previewPrepaymentGeneration(user: CurrentUser, input: unknown, tx: DbTransactionClient = db) {
  const { body, legacy } = parsePrepaymentGeneration(input);
  const previous = await tx.mucontInvoiceGeneration.findUnique({ where: { generationId: body.generationId }, select: { generationId: true } });
  if (previous) return previewInvoiceGeneration(user, legacy, tx, { rawInput: body, fundingPools: [] });
  if (body.schemaVersion !== 2) conflict('Unsupported manual preview.');
  await validatePlanForApplication(tx, body.plan, body.snapshot);
  return previewInvoiceGeneration(user, legacy, tx, { rawInput: body, fundingPools: await planFundingPools(tx, body.snapshot) });
}

export async function acceptPrepaymentGeneration(input: unknown, manual?: ManualIntent, historyUser?: CurrentUser, protocol: 2 | 3 = 2) {
  const { body, legacy } = parsePrepaymentGeneration(input, protocol);
  const shared = body.schemaVersion===3 ? body.snapshot : undefined;
  const ordinary = body.schemaVersion===3 ? ordinarySources(body.snapshot) : body.snapshot;
  const result = await acceptInvoiceGeneration(legacy, manual, historyUser, {
    rawInput: body, shared,
    formatResponse: response => generationResponseSchema.parse({ ...response, schemaVersion: 2, plan: body.plan }),
    verifyReplay: async (tx, invoiceId) => {
      const plan = await tx.prepaymentPlan.findUnique({ where: { id: body.plan.planId },
        select: { id: true, invoiceBatchId: true, version: true, planHash: true, state: true, ledgerInvoiceId: true } });
      if (!plan || plan.id !== body.plan.planId || plan.invoiceBatchId !== body.snapshot.invoiceBatchId
        || plan.version !== body.plan.version || plan.planHash !== body.plan.hash || plan.ledgerInvoiceId !== invoiceId
        || !['APPLIED', 'SUPERSEDED'].includes(plan.state)) conflict('Generation payment evidence mismatch.', 'PREPAYMENT_PLAN_CONFLICT');
    },
    beforeApply: async tx => {
      if (shared) await requireSharedScope(tx, shared);
      await validatePlanForApplication(tx, body.plan, ordinary, shared);
      const pools = await planFundingPools(tx, ordinary);
      authorizeAllocationWrite(tx);
      return pools;
    },
    afterApply: async (tx, invoiceId, actorId) => { await applyPlan(tx, body.plan, invoiceId, actorId); },
  });
  const { revision, ...response } = result as Record<string, unknown>;
  const parsed = generationResponseSchema.parse({ ...response, schemaVersion: 2, plan: body.plan });
  return { ...parsed, schemaVersion:protocol, ...(manual && typeof revision === 'string' ? { revision } : {}) };
}
