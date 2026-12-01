import { z } from 'zod';

export const transitDatesBatchSize = 100;
// MuLedger also contains historical numbers longer than the 128-character source field.
const invoiceNo = z.string().min(1).max(191);
export const transitDatesRequest = z.object({
  invoiceNos: z.array(invoiceNo).min(1).max(transitDatesBatchSize),
});
export const transitDatesResponse = z.object({
  items: z.array(z.object({
    invoiceNo,
    estimatedArrivalDate: z.iso.date().nullable(),
    departureDate: z.iso.date().nullable(),
  })).max(transitDatesBatchSize),
});
export type TransitDates = z.infer<typeof transitDatesResponse>['items'][number];
