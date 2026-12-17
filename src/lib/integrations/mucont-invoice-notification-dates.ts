import {buyerWhere} from '../relocation/portions';
import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { MucontInvoiceError } from './mucont-invoice-contract';

import { readInvoiceSourceMetadata } from './mucont-invoice-date-projection';

export async function prepareNotificationInvoiceDates(input: {
  notificationIds?: string[]; customerIds?: string[]; invoiceWhere?: Prisma.InvoiceWhereInput;
}) {
  if (!input.notificationIds?.length && !input.customerIds?.length) return;
  const eventWhere = { id: { in: input.notificationIds || [] } };
  const sources = await db.mucontInvoiceSource.findMany({ where: { invoice: {
    canceledAt: null, AND: [input.invoiceWhere || {}, { OR: [
      { emailNotifications: { some: eventWhere } },
      { orders: { some: { receipts: { some: { emailNotifications: { some: eventWhere } } } } } },
      ...(input.customerIds?.length ? [{ orders: { some: buyerWhere(input.customerIds) } }] : []),
    ] }],
  } }, select: { invoiceId: true } });
  const result = await readInvoiceSourceMetadata(sources.flatMap((row) => row.invoiceId ? [row.invoiceId] : []));
  if (sources.some(({ invoiceId }) => {
    const row = invoiceId && result.get(invoiceId);
    return !row || row.stale || row.availability !== 'available' || !row.metadata || !row.readAt;
  })) {
    throw new MucontInvoiceError(503, 'SOURCE_DATES_UNVERIFIED', 'Source dates could not be verified. Notification preparation is deferred.');
  }
}
