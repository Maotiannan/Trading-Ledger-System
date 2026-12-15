import sample from '../../../tests/fixtures/shared-generation-v3.json';
import { generationRequestSchema } from './contract';
import { sharedFinancialHash,sharedGenerationSchema } from './shared-contract';

test('V3 hashes exact financial projection independently of ref ordering',()=>{
  const {snapshot}=sharedGenerationSchema.parse(sample);
  const hash='78a48f7e074dbf1e3ac8abe13bb3e7f3df67e7da569e00ec1ddde8b50c28e059';
  expect(sharedFinancialHash(snapshot)).toBe(hash);
  snapshot.customers[0].orderRefs.reverse();
  expect(sharedFinancialHash(snapshot)).toBe(hash);
  snapshot.customers[0].receivableOwnerUserId='other';
  expect(sharedFinancialHash(snapshot)).not.toBe(hash);
  expect(generationRequestSchema.safeParse({...sample,schemaVersion:2}).success).toBe(false);
});
test('disallow mismatched amounts and duplicate portions',()=>{
  const {snapshot}=sharedGenerationSchema.parse(sample);
  const refs=snapshot.customers[0].orderRefs;
  refs[0].goodsAmount='69.99';
  expect(()=>sharedFinancialHash(snapshot)).toThrow();
  refs[0].goodsAmount='70.00';
  refs[0].portionId=refs[1].portionId;
  expect(()=>sharedFinancialHash(snapshot)).toThrow();
});

import planSample from '../../../tests/fixtures/shared-plan-v3.json';
import { canonicalHash } from './contract';

test('V3 plan binds the exact transmitted timestamp and allocations', () => {
  const { schemaVersion, plan, financialHash, paymentSnapshotAt, snapshot, groups } = planSample;
  expect(sharedFinancialHash(sharedGenerationSchema.shape.snapshot.parse(snapshot))).toBe(financialHash);
  expect(canonicalHash({ schemaVersion, planId: plan.planId, version: plan.version,
    financialHash, paymentSnapshotAt, snapshot, groups })).toBe(plan.hash);
});
