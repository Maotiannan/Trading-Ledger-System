import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { invoiceSourceFetch } from './mucont-invoice-upstream';
import { metadataSchema, type InvoiceMetadata } from './mucont-invoice-contract';
import { logger } from '@/lib/logger';

// Shared by invoice reads, exports and notification snapshot preparation. No
// notification projector or financial write is invoked by cache refreshes.
export const INTERACTIVE_INVOICE_DATE_BUDGET_MS = 5000;

export async function readInvoiceSourceMetadata(invoiceIds: string[], options: { signal?: AbortSignal } = {}) {
  if (!invoiceIds.length) return new Map<string, { metadata: InvoiceMetadata | null; stale: boolean; availability: string; readAt: Date | null }>();
  const sources = await db.mucontInvoiceSource.findMany({ where: { invoiceId: { in: [...new Set(invoiceIds)] } } });
  const result = new Map<string, { metadata: InvoiceMetadata | null; stale: boolean; availability: string; readAt: Date | null }>();
  for (const source of sources) result.set(source.invoiceId!, { metadata: source.metadata as InvoiceMetadata | null,
    stale: true, availability: source.metadataAvailability, readAt: source.metadataReadAt });
  for (let index = 0; index < sources.length; index += 100) {
    if (options.signal?.aborted) break;
    const batch = sources.slice(index, index + 100);
    const ids = batch.map((row) => row.invoiceBatchId);
    try {
      const response = await invoiceSourceFetch('/integrations/muledger/invoices/metadata-query', {
        method: 'POST', headers: { 'X-MuLedger-Invoice-Fields': 'containerNo' },
        body: JSON.stringify({ invoiceBatchIds: ids }), ...(options.signal ? { signal: options.signal } : {}),
      });
      const parsed = metadataSchema.parse(await response.json());
      if (parsed.items.length !== ids.length || new Set(parsed.items.map((row) => row.invoiceBatchId)).size !== ids.length
        || parsed.items.some((row) => !ids.includes(row.invoiceBatchId))) throw new Error('Incomplete metadata response');
      if (options.signal?.aborted) break;
      const verifiedAt = new Date();
      const projections = await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT invoiceBatchId FROM MucontInvoiceSource WHERE invoiceBatchId IN (${Prisma.join(ids)}) ORDER BY invoiceBatchId FOR UPDATE`;
        const locked = await tx.mucontInvoiceSource.findMany({ where: { invoiceBatchId: { in: ids } },
          include: { invoice: { select: { shipDate: true, releaseDate: true, estimatedArrivalDate: true } } } });
        const unchanged: string[] = [];
        const output = new Map<string, { metadata: InvoiceMetadata | null; stale: boolean; availability: string; readAt: Date | null }>();
        for (const item of parsed.items) {
          const cached = locked.find(row => row.invoiceBatchId === item.invoiceBatchId);
          const source = batch.find(row => row.invoiceBatchId === item.invoiceBatchId)!;
          if (!cached?.invoiceId || cached.invoiceId !== source.invoiceId) continue;
          const history = { metadata: cached.metadata as InvoiceMetadata | null, stale: true,
            availability: cached.metadataAvailability, readAt: cached.metadataReadAt };
          output.set(cached.invoiceId, history);
          if (item.availability !== 'available') {
            if (cached.metadataVersion !== source.metadataVersion || cached.metadataReadAt?.getTime() !== source.metadataReadAt?.getTime()) continue;
            await tx.mucontInvoiceSource.update({ where: { invoiceBatchId: item.invoiceBatchId }, data: { metadataAvailability: item.availability } });
            history.availability = item.availability;
            continue;
          }
          if (cached.metadataVersion > item.metadataVersion) continue;
          const previous = history.metadata;
          const sameVersion = cached.metadataVersion === item.metadataVersion && previous;
          // Old responses omit containerNo. Only enrich that missing key at the same revision.
          const enrich = sameVersion && previous.containerNo === undefined && item.containerNo !== undefined;
          if (sameVersion) {
            if (item.containerNo === undefined && previous.containerNo !== undefined) item.containerNo = previous.containerNo;
            const expected = enrich ? { ...previous, containerNo: item.containerNo } : previous;
            if (!isDeepStrictEqual(item, expected) || (cached.metadataAvailability !== 'available'
              && cached.metadataAvailability !== source.metadataAvailability)) continue;
          }
          if (sameVersion && !enrich) {
            unchanged.push(item.invoiceBatchId);
          } else {
            await tx.mucontInvoiceSource.update({ where: { invoiceBatchId: item.invoiceBatchId }, data: {
              metadata: item as Prisma.InputJsonValue, metadataVersion: item.metadataVersion,
              metadataReadAt: verifiedAt, metadataAvailability: 'available',
            } });
          }
          const dates = {
            shipDate: item.departureDate ? new Date(item.departureDate + 'T00:00:00Z') : null,
            releaseDate: item.releaseDate ? new Date(item.releaseDate + 'T00:00:00Z') : null,
            estimatedArrivalDate: item.estimatedArrivalDate ? new Date(item.estimatedArrivalDate + 'T00:00:00Z') : null,
          };
          if (!isDeepStrictEqual(cached.invoice, dates)) await tx.invoice.update({ where: { id: cached.invoiceId }, data: dates });
          output.set(cached.invoiceId, { metadata: item, stale: false, availability: 'available', readAt: verifiedAt });
        }
        if (unchanged.length) await tx.mucontInvoiceSource.updateMany({ where: { invoiceBatchId: { in: unchanged } },
          data: { metadataReadAt: verifiedAt, metadataAvailability: 'available' } });
        return output;
      });
      for (const [id, row] of projections) result.set(id, row);
    } catch (error) {
      logger.warn('mucont.invoice.metadata.stale', { invoiceCount: batch.length, cause: error instanceof Error ? error.name : 'unknown' });
    }
  }
  return result;
}

export function sourceDateFields(metadata: InvoiceMetadata | null) {
  return metadata ? { shipDate: metadata.departureDate, releaseDate: metadata.releaseDate, estimatedArrivalDate: metadata.estimatedArrivalDate } : {};
}

export function resolveInvoiceDateProjection<T extends { shipDate?: Date | null; releaseDate?: Date | null;
  mucontSource?: { metadata: unknown; metadataAvailability: string; metadataReadAt: Date | null } | null }>(invoice: T): T & {
    sourceMetadataStale?: boolean; sourceMetadataReadAt?: string | null;
  } {
  if (!invoice.mucontSource) return invoice;
  const source = invoice.mucontSource;
  const metadata = source.metadata as InvoiceMetadata | null;
  return { ...invoice,
    ...(metadata ? {
      shipDate: metadata.departureDate ? new Date(metadata.departureDate + 'T00:00:00Z') : null,
      releaseDate: metadata.releaseDate ? new Date(metadata.releaseDate + 'T00:00:00Z') : null,
    } : {}),
    sourceMetadataReadAt: source.metadataReadAt?.toISOString() || null,
    sourceMetadataStale: source.metadataAvailability !== 'available' || !metadata || !source.metadataReadAt,
  };
}

export async function refreshSourceInvoiceDateRows<T extends { id: string; shipDate?: Date | null; releaseDate?: Date | null;
  mucontSource?: unknown }>(rows: T[]): Promise<Array<T & { sourceMetadataStale?: boolean }>> {
  const ids = rows.filter((row) => row.mucontSource).map((row) => row.id);
  const metadata = await readInvoiceSourceMetadata(ids, { signal: AbortSignal.timeout(INTERACTIVE_INVOICE_DATE_BUDGET_MS) });
  return rows.map((row) => {
    const current = metadata.get(row.id);
    if (!current) return row.mucontSource ? { ...row, sourceMetadataStale: true } : row;
    const { mucontSource: _source, ...publicRow } = row;
    return { ...publicRow,
      ...(current.metadata ? {
        shipDate: current.metadata.departureDate ? new Date(current.metadata.departureDate + 'T00:00:00Z') : null,
        releaseDate: current.metadata.releaseDate ? new Date(current.metadata.releaseDate + 'T00:00:00Z') : null,
      } : {}),
      sourceMetadataStale: current.stale, sourceMetadataReadAt: current.readAt?.toISOString() || null,
    } as unknown as T & { sourceMetadataStale?: boolean };
  });
}
