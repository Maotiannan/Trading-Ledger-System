import { z } from 'zod';
import { invoicePayloadHash } from './mucont-invoice-contract';

const id = z.string().min(1).max(128).refine(value => value === value.trim());
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const publication = z.strictObject({
  generationId: id, publicationSequence: z.number().int().positive().max(2147483647), payloadHash: hash,
});
export const previewSchema = publication.extend({ requestId: id, invoiceBatchId: id, actorAccountId: id });
export const commitSchema = previewSchema.extend({ expectedRevision: hash });
export type Preview = z.infer<typeof previewSchema>;
export type Commit = z.infer<typeof commitSchema>;
export const historicalSchema = z.strictObject({
  requestId: z.uuid(), invoiceRevision: hash, expectedRevision: hash.optional(), supportsReturns: z.literal(true).optional(),
});
export const deletionEvidence = z.strictObject({
  invoiceBatchId: id, sourceState: z.enum(['PRESENT', 'DELETED', 'UNKNOWN']),
  publication: publication.nullable(), deletionAuditId: id.nullable(),
});
export const receiptSchema = previewSchema.extend({
  ledgerRevision: hash, receiptId: hash, status: z.literal('CANCELLED'), reasonCodes: z.array(z.never()).max(0),
});
export const terminalKey = (batch: string) => invoicePayloadHash(['invoice-cancellation-v1', batch]);
