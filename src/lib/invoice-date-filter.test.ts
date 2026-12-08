import { filterInvoicesByMissingDates } from './invoice-date-filter';

it('intersects date filters, excludes pools, and separates unverified source dates', () => {
  const rows = [
    { invNo: 'both', releaseDate: null, shipDate: null },
    { invNo: 'release', releaseDate: null, shipDate: '2026-12-01' },
    { invNo: 'ship', releaseDate: '2026-12-02', shipDate: null },
    { invNo: 'DEPOSIT_POOL' },
    { invNo: 'Un_Associated' },
    { invNo: 'unknown', source: { metadataStale: true, metadataAvailability: 'available' } },
    { invNo: 'confirmed', source: { metadataStale: false, metadataAvailability: 'available' }, releaseDate: null, shipDate: null },
  ];
  expect(filterInvoicesByMissingDates(rows, { release: false, ship: false }).rows).toBe(rows);
  expect(filterInvoicesByMissingDates(rows, { release: true, ship: false }).rows.map(row => row.invNo))
    .toEqual(['both', 'release', 'confirmed']);
  expect(filterInvoicesByMissingDates(rows, { release: false, ship: true }).rows.map(row => row.invNo))
    .toEqual(['both', 'ship', 'confirmed']);
  expect(filterInvoicesByMissingDates(rows, { release: true, ship: true })).toEqual({
    rows: [rows[0], rows[6]], unverified: 1,
  });
});
