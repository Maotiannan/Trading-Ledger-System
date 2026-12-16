/** @jest-environment node */
import vectors from '../../../docs/integrations/invoice-cancellation-v1/fixtures.json';
import { parsePrepaymentGeneration } from '@/lib/prepayments/generation';
import { invoicePayloadHash, parseInvoiceGeneration } from './mucont-invoice-contract';
import { previewSchema, commitSchema, deletionEvidence, receiptSchema } from './invoice-cancellation-contract';

it.each(vectors.vectors)('binds the archived wire payload to $payloadHash', ({ payload, payloadHash }) => {
  const accepted = payload.schemaVersion === 1 ? parseInvoiceGeneration(payload)
    : parsePrepaymentGeneration(payload, payload.schemaVersion === 3 ? 3 : 2).body;
  expect(invoicePayloadHash(accepted)).toBe(payloadHash);
});
it('uses separate preview, commit and completed receipt shapes', () => {
  expect(previewSchema.parse(vectors.preview)).toEqual(vectors.preview);
  expect(commitSchema.parse(vectors.commit)).toEqual(vectors.commit);
  expect(receiptSchema.parse(vectors.cancelled)).toEqual(vectors.cancelled);
  expect(deletionEvidence.parse(vectors.evidence)).toEqual(vectors.evidence);
  expect(commitSchema.safeParse(vectors.preview).success).toBe(false);
  expect(previewSchema.safeParse(vectors.commit).success).toBe(false);
  expect(receiptSchema.safeParse(vectors.ready).success).toBe(false);
});
