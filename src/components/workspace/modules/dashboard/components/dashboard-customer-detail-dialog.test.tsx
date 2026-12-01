import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DashboardCustomerDetailDialog } from './dashboard-customer-detail-dialog';

import { downloadCustomerOutstandingStatement } from '@/lib/customer-outstanding-export-image';
import { apiCall } from '@/components/workspace/api/client';

jest.mock('@/lib/customer-outstanding-export-image', () => ({ downloadCustomerOutstandingStatement: jest.fn() }));
jest.mock('@/components/workspace/api/client', () => ({
  ...jest.requireActual('@/components/workspace/api/client'), apiCall: jest.fn(),
}));
beforeEach(() => jest.mocked(apiCall).mockReset().mockResolvedValue({ success: true, data: [] }));

const tx = (_zh: string, en: string) => en;
const noop = () => undefined;

const history = {
  orders: [{ id: 'order-1', orderNo: 'AB-01', invNo: 'INV-1', amount: 1000, outstanding: 750 }],
  orderPagination: { page: 1, pageSize: 10, totalItems: 1, totalPages: 1 },
  receipts: [{
    id: 'receipt-1', receiptNo: '0010001', orderNo: 'AB-01', invNo: 'INV-1', usd: 250,
    status: 'RECEIVED', date: '2026-08-01', createdAt: '2026-08-02T08:00:00.000Z',
  }],
  receiptPagination: { page: 1, pageSize: 10, totalItems: 1, totalPages: 1 },
};

const outstanding = {
  customerId: 'customer-1',
  customerKey: 'customer:customer-1',
  customerLabel: 'AB',
  customerMark: 'AB',
  totalOutstanding: 1250,
  statusSubtotals: { released: 750, inTransit: 500 },
  orders: [
    {
      orderId: 'order-released', orderNo: 'AB-01', invNo: 'INV-1', outstanding: 750,
      statusGroup: 'RELEASED' as const, releaseDate: '2026-08-01T00:00:00.000Z', daysSinceRelease: 23,
    },
    {
      orderId: 'order-transit', orderNo: 'AB-02', invNo: 'INV-2', outstanding: 500,
      statusGroup: 'IN_TRANSIT' as const, releaseDate: null, daysSinceRelease: null,
    },
  ],
};

const historyProps = {
  loading: false,
  error: '',
  history,
  tx,
  orderPageSizeOptions: [5, 10, 15, 20],
  receiptPageSizeOptions: [5, 10, 15, 20],
  onOrderPreviousPage: noop,
  onOrderNextPage: noop,
  onOrderPageSizeChange: noop,
  onReceiptPreviousPage: noop,
  onReceiptNextPage: noop,
  onReceiptPageSizeChange: noop,
};

describe('DashboardCustomerDetailDialog', () => {
  it('looks up only distinct transit invoice numbers and displays independent month/day cells', async () => {
    jest.mocked(apiCall).mockResolvedValue({ success: true, data: [
      { invoiceNo: 'INV-2', estimatedArrivalDate: '2027-01-03', departureDate: '2026-12-01' },
      { invoiceNo: 'INV-3', estimatedArrivalDate: null, departureDate: '2026-11-05' },
    ] });
    const transit = outstanding.orders[1];
    render(<DashboardCustomerDetailDialog open customerId="customer-1" title="AB"
      outstanding={{ ...outstanding, orders: [...outstanding.orders,
        { ...transit, orderId: 'second' }, { ...transit, orderId: 'third', invNo: 'INV-3' },
        { ...transit, orderId: 'missing', invNo: 'UNKNOWN' }] }}
      historyProps={historyProps} unboundMessage="" tx={tx} onOpenChange={noop} />);
    const section = screen.getByText('In Transit').closest('section')!;
    await within(section).findAllByText('01/03');
    expect(within(section).getAllByRole('columnheader').map(h => h.textContent))
      .toEqual(['ORDER NO', 'INV NO', 'Balance', 'ETA', 'Departure']);
    expect(within(section).getAllByRole('row').slice(1).map(row =>
      within(row).getAllByRole('cell').slice(-2).map(cell => cell.textContent)))
      .toEqual([['01/03', '12/01'], ['01/03', '12/01'], ['-', '11/05'], ['-', '-']]);
    expect(apiCall).toHaveBeenCalledTimes(1);
    expect(JSON.parse(jest.mocked(apiCall).mock.calls[0][1]!.body as string).invoiceNos)
      .toEqual(['INV-2', 'INV-3', 'UNKNOWN']);
    expect(within(screen.getByText('Released').closest('section')!).queryByText('ETA')).toBeNull();
  });

  it('keeps order balances visible when shipping dates cannot be read', async () => {
    jest.mocked(apiCall).mockRejectedValue(new Error('unavailable'));
    render(<DashboardCustomerDetailDialog open customerId="customer-1" title="AB" outstanding={outstanding}
      historyProps={historyProps} unboundMessage="" tx={tx} onOpenChange={noop} />);
    const section = screen.getByText('In Transit').closest('section')!;
    expect(await within(section).findByRole('status')).toHaveTextContent('Shipping dates are temporarily unavailable.');
    expect(within(section).getByText('$500')).toBeInTheDocument();
    expect(within(section).getAllByRole('cell').slice(-2).map(cell => cell.textContent)).toEqual(['-', '-']);
  });

  it('stacks outstanding status sections above order and receipt history', async () => {
    await act(async () => render(
      <DashboardCustomerDetailDialog
        open
        customerId="customer-1"
        title="AB"
        outstanding={outstanding}
        historyProps={historyProps}
        unboundMessage="Customer history unavailable"
        tx={tx}
        onOpenChange={noop}
      />,
    ));

    const dialog = screen.getByTestId('dashboard-customer-detail-dialog');
    expect(within(dialog).getByText('Total Unpaid: $1,250')).toBeInTheDocument();
    expect(within(dialog).getByText('Released')).toBeInTheDocument();
    expect(within(dialog).getByText('In Transit')).toBeInTheDocument();
    const historicalOrders = within(dialog).getByText('Historical Orders');
    const recentReceipts = within(dialog).getByText('Recent Receipts');
    expect(recentReceipts.compareDocumentPosition(historicalOrders) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const sectionTitles = Array.from(dialog.querySelectorAll('[data-customer-detail-section]'))
      .map((node) => node.getAttribute('data-customer-detail-section'));
    expect(sectionTitles).toEqual(['released', 'in-transit', 'history']);
  });

  it('keeps outstanding visible and refuses to guess history for an unbound row', async () => {
    await act(async () => render(
      <DashboardCustomerDetailDialog
        open
        customerId={null}
        title="UNKNOWN-01"
        outstanding={{ ...outstanding, customerId: null, customerKey: 'order:unknown' }}
        historyProps={{ ...historyProps, history: null }}
        unboundMessage="Customer history is unavailable because this order is not linked to a customer."
        tx={tx}
        onOpenChange={noop}
      />,
    ));

    expect(screen.getByText('Total Unpaid: $1,250')).toBeInTheDocument();
    expect(screen.getByText('Customer history is unavailable because this order is not linked to a customer.')).toBeInTheDocument();
    expect(screen.queryByText('Historical Orders')).not.toBeInTheDocument();
  });

  it('exports the dates already shown for the current customer, even if the language picker opens first', async () => {
    let complete!: (value: unknown) => void;
    jest.mocked(apiCall).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const dates = { invoiceNo: 'INV-2', estimatedArrivalDate: '2027-01-11', departureDate: null };
    render(<DashboardCustomerDetailDialog open customerId="customer-1" title="AB" outstanding={outstanding}
      historyProps={historyProps} unboundMessage="" tx={tx} onOpenChange={noop} />);

    fireEvent.click(screen.getByRole('button', { name: 'Download outstanding statement' }));
    const french = screen.getByRole('button', { name: 'Français' });
    expect(french).toBeDisabled();
    await act(async () => complete({ success: true, data: [dates] }));
    expect(french).toBeEnabled();
    fireEvent.click(french);
    expect(await within(screen.getByText('In Transit').closest('section')!).findByText('01/11')).toBeVisible();
    expect(downloadCustomerOutstandingStatement).toHaveBeenCalledWith(expect.objectContaining({
      outstanding, transitDates: new Map([['INV-2', dates]]), labels: expect.objectContaining({ days: 'JOURS' }),
    }));
    expect(apiCall).toHaveBeenCalledTimes(1);
  });

  it('asks for the statement language before exporting', async () => {
    render(
      <DashboardCustomerDetailDialog
        open
        customerId="customer-1"
        title="AB"
        outstanding={outstanding}
        historyProps={historyProps}
        unboundMessage="Customer history unavailable"
        tx={tx}
        onOpenChange={noop}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Download outstanding statement' }));
    await waitFor(() => expect(screen.getByText('Choose statement language')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'English' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Français' })).toBeInTheDocument();
  });
});
