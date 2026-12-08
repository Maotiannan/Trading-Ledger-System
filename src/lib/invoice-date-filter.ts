import { SYSTEM_POOL_INVOICE_NOS } from './payment-type-classifier';

export type MissingInvoiceDates = { release: boolean; ship: boolean };

type InvoiceDates = {
  invNo: string;
  releaseDate?: string | null;
  shipDate?: string | null;
  source?: { metadataStale: boolean; metadataAvailability: string };
};

export function filterInvoicesByMissingDates<T extends InvoiceDates>(rows: T[], filters: MissingInvoiceDates, currentListVerified = true) {
  if (!filters.release && !filters.ship) return { rows, unverified: 0 };
  let unverified = 0;
  const filtered = rows.filter(row => {
    if (SYSTEM_POOL_INVOICE_NOS.has(row.invNo)) return false;
    if (row.source && (!currentListVerified || row.source.metadataStale || row.source.metadataAvailability !== 'available')) {
      unverified += 1;
      return false;
    }
    return (!filters.release || row.releaseDate == null) && (!filters.ship || row.shipDate == null);
  });
  return { rows: filtered, unverified };
}
