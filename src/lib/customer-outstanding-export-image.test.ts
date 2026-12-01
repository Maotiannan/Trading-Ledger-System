import { customerOutstandingStatementLabels } from './customer-outstanding-statement-labels';
import { buildCustomerOutstandingStatementSvg, renderCustomerOutstandingStatementSvg } from './customer-outstanding-export-image';

describe('customer outstanding statement export', () => {
  it('renders DAYS for released orders and omits it from in-transit rows', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['logo'], { type: 'image/png' }),
    } as Response);
    Object.defineProperty(global, 'fetch', { configurable: true, writable: true, value: fetchMock });

    const svg = await buildCustomerOutstandingStatementSvg({
      customerMark: 'AB',
      statementDate: '28/09/2026',
      outstanding: {
        customerId: 'customer-1',
        customerKey: 'customer:customer-1',
        customerLabel: 'AB',
        customerMark: 'AB',
        totalOutstanding: 1250,
        statusSubtotals: { released: 750, inTransit: 500 },
        orders: [
          { orderId: 'released', orderNo: 'AB-01', invNo: 'INV-1', outstanding: 750, statusGroup: 'RELEASED', releaseDate: '2026-08-01', daysSinceRelease: 23 },
          { orderId: 'transit', orderNo: 'AB-02', invNo: 'INV-2', outstanding: 500, statusGroup: 'IN_TRANSIT', releaseDate: null, daysSinceRelease: null },
        ],
      },
      labels: {
        title: 'Customer Outstanding Statement', customer: 'Customer', statementDate: 'Statement Date',
        totalUnpaid: 'Total Unpaid', released: 'Released Orders', inTransit: 'In-Transit Orders',
        orderNo: 'ORDER NO', balance: 'BALANCE', days: 'DAYS', subtotal: 'Subtotal', contactNote: 'Contact MU Group',
      },
    });

    expect(svg).toContain('DAYS');
    expect(svg).toContain('>23<');
    expect(fetchMock).toHaveBeenCalledWith('/detail-export/payment-detail-logo.png', { credentials: 'same-origin' });
    delete (global as { fetch?: unknown }).fetch;
  });

  it.each(['en', 'fr'] as const)('prints the two dates on the right of each transit row in %s', language => {
    const labels = customerOutstandingStatementLabels(language);
    const orders = ['A', 'B', 'C', 'A'].map((invNo, i) => ({
      orderId: String(i), orderNo: `ORDER-${i}`, invNo, outstanding: 100,
      statusGroup: 'IN_TRANSIT' as const, releaseDate: null, daysSinceRelease: null,
    }));
    const svg = renderCustomerOutstandingStatementSvg({
      labels, customerMark: 'SAMPLE', statementDate: '2026-12-01',
      outstanding: { customerId: null, customerKey: 'sample', customerLabel: 'SAMPLE', customerMark: 'SAMPLE',
        statusSubtotals: { released: 0, inTransit: 400 }, totalOutstanding: 400, orders },
      transitDates: new Map([
        ['A', { invoiceNo: 'A', estimatedArrivalDate: '2027-01-11', departureDate: '2026-11-07' }],
        ['B', { invoiceNo: 'B', estimatedArrivalDate: null, departureDate: '2026-12-03' }],
      ]),
    }, '');
    const lines = Array.from(new DOMParser().parseFromString(svg, 'image/svg+xml').querySelectorAll('text'));
    const rowFor = (label: string) => {
      const y = lines.find(node => node.textContent === label)?.getAttribute('y');
      return lines.filter(node => node.getAttribute('y') === y);
    };
    const headers = rowFor('ETA');
    expect(headers.map(node => node.textContent)).toEqual([labels.orderNo, labels.balance, 'ETA', 'DEPARTURE']);
    const columnXs = headers.map(node => node.getAttribute('x'));
    expect(columnXs.map(Number)).toEqual([...columnXs.map(Number)].sort((a, b) => a - b));
    for (const [index, dates] of [['11/01/2027', '07/11/2026'], ['-', '03/12/2026'], ['-', '-'], ['11/01/2027', '07/11/2026']].entries()) {
      const row = rowFor(`ORDER-${index}`);
      expect(row.slice(-2).map(node => node.textContent)).toEqual(dates);
      expect(row.map(node => node.getAttribute('x'))).toEqual(columnXs);
    }
    expect(lines.filter(node => node.textContent === 'ETA')).toHaveLength(1);
    const subtotal = lines.find(node => node.textContent === '$400' && node.getAttribute('class') === 'subtotal');
    expect(subtotal?.getAttribute('x')).toBe(columnXs[1]);
  });
});
