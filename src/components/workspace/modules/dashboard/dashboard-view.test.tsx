import { invalidateLedgerData } from './ledger-data-revalidation';
import { rememberDashboardSummary, readDashboardSummaryCache } from './dashboard-summary-cache';
import { clearClientUserPreferences } from '@/components/workspace/modules/shared/user-preferences-cache';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Dashboard } from './dashboard-view';
import { apiCall, useLatestRequestGuard, useUiText } from '@/components/workspace/shared';
import { DEFAULT_DASHBOARD_LAYOUT } from '@/lib/dashboard-layout-preference';
import { useStore } from '@/lib/store';

jest.mock('@/components/workspace/shared', () => ({
  IMPORT_RESULT_PAGE_SIZE: 10,
  apiCall: jest.fn(async () => ({ success: true, data: null })),
  fetchCustomerCandidatesByMark: jest.fn(),
  fetchServerDate: jest.fn(),
  getApiResponseErrorMessage: jest.fn(async () => 'Export failed'),
  getDisplayImageUrl: jest.fn((value: string) => value),
  getErrorMessage: jest.fn((error: unknown) => String(error)),
  initCustomerImportRowViews: jest.fn(),
  initInvoiceImportRowViews: jest.fn(),
  mergeCustomerImportRowViews: jest.fn(),
  mergeInvoiceImportRowViews: jest.fn(),
  summarizeRowsForAlert: jest.fn(),
  toCustomerImportRowResults: jest.fn(),
  toCustomerImportRowResultsFromIssues: jest.fn(),
  toDateInputValue: jest.fn(),
  toInvoiceImportRowResults: jest.fn(),
  toInvoiceImportRowResultsFromIssues: jest.fn(),
  useLatestRequestGuard: jest.fn(),
  useUiText: jest.fn(),
}));

jest.mock('@/lib/store', () => ({
  useStore: Object.assign(jest.fn(), { getState: jest.fn() }),
}));

jest.mock('./components/customer-analytics-card', () => ({
  CustomerAnalyticsCard: () => <div data-testid="customer-analytics-card">Customer Analytics</div>,
}));

jest.mock('next-intl', () => ({
  useLocale: jest.fn(() => 'en'),
  useTranslations: jest.fn(() => (key: string, values?: Record<string, unknown>) => {
    if (key === 'detailItems') return `${values?.count ?? 0} items`;
    if (key === 'total') return `Total ${values?.value ?? ''}`;
    return key;
  }),
}));

const mockApiCall = apiCall as jest.Mock;
const mockUseLatestRequestGuard = useLatestRequestGuard as jest.Mock;
const mockUseUiText = useUiText as jest.Mock;
const mockUseStore = useStore as unknown as jest.Mock;

function makeSummary() {
  return {
    invoiceCount: 2,
    unpaidTotal: 1000,
    pendingReceipts: 0,
    pendingReceiptsAmount: 0,
    waitingSwift: 0,
    pendingDeletion: 0,
    recentReceipts: [],
    recentDetails: [],
    releasedInvoices: [
      {
        id: 'invoice-released',
        invNo: 'L25MH090002',
        releaseDate: '2026-05-01T00:00:00.000Z',
        daysSinceRelease: 7,
        outstanding: 1000,
        orders: [
          {
            orderId: 'order-high',
            orderNo: 'SUPER DT2-09',
            amount: 1500,
            outstanding: 750,
          },
          {
            orderId: 'order-low',
            orderNo: 'SUPER DT2-08',
            amount: 500,
            outstanding: 250,
          },
        ],
      },
    ],
    customerOutstanding: [
      {
        customerId: 'super-dt2',
        customerKey: 'customer:super-dt2',
        customerLabel: 'SUPER DT2',
        customerMark: 'SUPER DT2',
        totalOutstanding: 1000,
        statusSubtotals: {
          inTransit: 250,
          released: 750,
        },
        orders: [
          {
            orderId: 'order-in-transit',
            orderNo: 'SUPER DT2-10',
            invNo: 'L25MH090004',
            outstanding: 250,
            statusGroup: 'IN_TRANSIT',
            releaseDate: null,
            daysSinceRelease: null,
          },
          {
            orderId: 'order-released',
            orderNo: 'SUPER DT2-09',
            invNo: 'L25MH090002',
            outstanding: 750,
            statusGroup: 'RELEASED',
            releaseDate: '2026-05-01T00:00:00.000Z',
            daysSinceRelease: 7,
          },
        ],
      },
    ],
  };
}

describe('Dashboard customer outstanding status dialog', () => {
  beforeEach(() => {
    (useStore.getState as jest.Mock).mockImplementation(() => mockUseStore());
    clearClientUserPreferences();
    invalidateLedgerData();
    jest.clearAllMocks();
    mockUseLatestRequestGuard.mockReturnValue({ nextToken: jest.fn(() => 1), isLatest: jest.fn(() => true) });
    mockUseUiText.mockReturnValue((_zh: string, en: string) => en);
    mockUseStore.mockReturnValue({
      invoices: [],
      receipts: [],
      details: [],
      deletionRequests: [],
      user: { id: "admin-1", role: "ADMIN" },
    });
    mockApiCall.mockResolvedValue({ success: true, data: makeSummary() });
  });


  it('links the inclusive total to approvals and refreshes the relocation breakdown', async () => {
    const data = { ...makeSummary(), pendingDeletion: 7, pendingRelocations: 2 };
    mockApiCall.mockImplementation(async endpoint => ({ success: true, data: endpoint === 'dashboard?action=summary'
      ? { ...data } : { dashboardLayout: DEFAULT_DASHBOARD_LAYOUT } }));
    render(<Dashboard />);
    const link = await screen.findByRole('link', { name: /Pending Approvals 7 Including 2 order relocations/ });
    expect(link).toHaveAttribute('href', '/deletions');
    data.pendingDeletion = 6;
    data.pendingRelocations = 1;
    act(() => invalidateLedgerData());
    expect(await screen.findByRole('link', { name: /Pending Approvals 6 Including 1 order relocation/ })).toBeVisible();
  });

  it('shows cached summary immediately, checks it in the background, and rejects pre-write responses', async () => {
    const summary = makeSummary();
    rememberDashboardSummary('admin-1', summary);
    const endpoint = 'dashboard?action=summary';
    let resolveOld!: (value: unknown) => void;
    const old = new Promise(resolve => { resolveOld = resolve; });
    let calls = 0;
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === 'settings?view=user-preferences') return { success: true, data: { dashboardLayout: DEFAULT_DASHBOARD_LAYOUT } };
      if (url !== endpoint) return { success: false };
      calls += 1;
      return calls === 1 ? old : { success: true, data: { ...summary, releasedInvoices: [], customerOutstanding: [] } };
    });

    render(<Dashboard />);
    expect(await screen.findByRole('button', { name: 'L25MH090002' })).toBeInTheDocument();
    expect(calls).toBe(1);

    act(() => invalidateLedgerData());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'L25MH090002' })).not.toBeInTheDocument());
    expect(calls).toBe(2);
    await act(async () => resolveOld({ success: true, data: summary }));
    expect(screen.queryByRole('button', { name: 'L25MH090002' })).not.toBeInTheDocument();
    expect(readDashboardSummaryCache<typeof summary>('admin-1')?.value.releasedInvoices).toEqual([]);

    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(calls).toBe(3));
  });

  it('clears ranked preview debt once the customer history confirms no remaining balance', async () => {
    const summary = makeSummary();
    mockApiCall.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'settings?view=user-preferences') return { success: true, data: { dashboardLayout: DEFAULT_DASHBOARD_LAYOUT } };
      if (endpoint === 'dashboard?action=summary') return { success: true, data: summary };
      return { success: true, data: {
        customer: { id: 'super-dt2', name: 'Synthetic customer', mark: 'SUPER DT2' },
        orders: [], receipts: [], outstanding: null,
      } };
    });

    render(<Dashboard />);
    fireEvent.click(await screen.findByRole('button', { name: 'SUPER DT2' }));
    const dialog = within(await screen.findByTestId('dashboard-customer-detail-dialog'));
    expect(await dialog.findByText('Total Unpaid: $0')).toBeInTheDocument();
    expect(dialog.queryByText('Total Unpaid: $1,000')).not.toBeInTheDocument();
  });

  it('displays full totals to cents and resets the released invoice page on sorting', async () => {
    const summary = makeSummary();
    const releasedInvoices = Array.from({ length: 11 }, (_, index) => ({
      ...summary.releasedInvoices[0], id: 'invoice-' + index, invNo: 'FIXTURE-' + index,
      releaseDate: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
      daysSinceRelease: 16 - index, outstanding: 1.01,
    }));
    mockApiCall.mockImplementation(async (endpoint: string) => ({
      success: true, data: endpoint === 'settings?view=user-preferences'
        ? { dashboardLayout: DEFAULT_DASHBOARD_LAYOUT }
        : { ...summary, releasedInvoices, outstandingTotals: { released: 11.11, inTransit: 0.29 } },
    }));
    render(<Dashboard />);
    const invoiceCard = within((await screen.findByText('Released Unpaid Invoices')).closest('[data-slot="card"]') as HTMLElement);
    expect(await invoiceCard.findByText('Total: $11.11')).toBeInTheDocument();
    expect(screen.getByText('Released Total: $11.11')).toBeInTheDocument();
    expect(screen.getByText('In Transit Total: $0.29')).toBeInTheDocument();
    expect(invoiceCard.getByRole('button', { name: 'FIXTURE-0' })).toBeInTheDocument();
    fireEvent.click(invoiceCard.getByRole('button', { name: 'Next' }));
    expect(invoiceCard.getByRole('button', { name: 'FIXTURE-10' })).toBeInTheDocument();
    fireEvent.click(invoiceCard.getByRole('button', { name: 'Oldest first' }));
    expect(invoiceCard.getAllByRole('button', { name: /^FIXTURE-/ })[0]).toHaveTextContent('FIXTURE-10');
    expect(invoiceCard.queryByRole('button', { name: 'FIXTURE-0' })).not.toBeInTheDocument();
  });

  it('does not request the optional SWIFT card in the default layout', async () => {
    mockApiCall.mockImplementation(async (endpoint: string) => ({
      success: true,
      data: endpoint === 'settings?view=user-preferences' ? { dashboardLayout: DEFAULT_DASHBOARD_LAYOUT } : makeSummary(),
    }));
    render(<Dashboard />);
    await screen.findByText('Pending Approvals');
    expect(screen.queryByTestId('dashboard-bank-transfer-swifts')).not.toBeInTheDocument();
    expect(mockApiCall.mock.calls.some(([url]) => url.includes('bank-transfer-swifts'))).toBe(false);
  });

  it('renders and paginates the enabled SWIFT card in its saved position, opening attachments on demand', async () => {
    const card = { id: 'bank-transfer-swifts', visible: true };
    const sections = DEFAULT_DASHBOARD_LAYOUT.sections.map(section => section.id !== 'summary' ? section : ({
      ...section, cards: [card, ...section.cards.filter(item => item.id !== card.id)],
    }));
    mockApiCall.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'settings?view=user-preferences') return { success: true, data: { dashboardLayout: { sections } } };
      if (!endpoint.startsWith('dashboard?action=bank-transfer-swifts')) return { success: true, data: makeSummary() };
      const page = endpoint.endsWith('=2') ? 2 : 1;
      return { success: true, data: {
        items: page === 1 ? [{
          id: 'flagged', date: '2026-12-01T09:00:00Z', amount: 10.25, senderName: 'Synthetic Sender',
          hasError: true, errorMessage: 'Check amount', imageUrl: '/fixture-swift.jpg', imageName: 'Synthetic SWIFT.jpg',
        }] : [{ id: 'no-attachment', amount: 4.35, hasError: false }],
        totalAmount: 204.75, pagination: { page, totalPages: 2, totalItems: 21 },
      } };
    });
    render(<Dashboard />);
    const group = within(await screen.findByTestId('dashboard-bank-transfer-swifts'));
    expect(await group.findByText('Synthetic Sender')).toBeInTheDocument();
    expect(group.getByText('01/12/2026')).toBeInTheDocument();
    expect(group.getByText('$10.25')).toBeInTheDocument();
    expect(group.getByText('Flagged')).toBeInTheDocument();
    expect(group.getByText('Check amount')).toBeInTheDocument();
    expect(group.getByText(/21 transfers.*\$204\.75/)).toBeInTheDocument();
    expect(screen.getByTestId('dashboard-bank-transfer-swifts').previousElementSibling).toBeNull();
    expect(screen.queryByAltText('Synthetic SWIFT.jpg')).not.toBeInTheDocument();
    fireEvent.click(group.getByRole('button', { name: 'Preview SWIFT' }));
    expect(screen.getByAltText('Synthetic SWIFT.jpg')).toHaveAttribute('src', '/fixture-swift.jpg');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(group.getByRole('button', { name: 'Next' }));
    expect(await group.findByText('$4.35')).toBeInTheDocument();
    expect(group.getByText(/21 transfers.*\$204\.75/)).toBeInTheDocument();
    expect(group.queryByRole('button', { name: 'Preview SWIFT' })).not.toBeInTheDocument();
  });

  it('shows customer outstanding rows split by transit and released status with subtotals', async () => {
    mockApiCall.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'dashboard?action=summary') return { success: true, data: makeSummary() };
      if (endpoint === 'settings?view=user-preferences') return { success: true, data: { dashboardLayout: DEFAULT_DASHBOARD_LAYOUT } };
      if (endpoint.startsWith('dashboard/customer-history-search?action=history&customerId=super-dt2')) return {
        success: true,
        data: {
          customer: { id: 'super-dt2', mark: 'SUPER DT2', name: 'Super Customer' },
          orderNames: ['SUPER DT2'],
          orders: [{ id: 'order-released', orderNo: 'SUPER DT2-09', invNo: 'L25MH090002', amount: 1500, outstanding: 750 }],
          orderPagination: { page: 1, pageSize: 10, totalItems: 1, totalPages: 1 },
          receipts: [],
          receiptPagination: { page: 1, pageSize: 10, totalItems: 0, totalPages: 1 },
          outstanding: makeSummary().customerOutstanding[0],
        },
      };
      return { success: false };
    });

    await act(async () => {
      render(<Dashboard />);
    });

    const customerButton = await screen.findByRole('button', { name: 'SUPER DT2' });
    const rankingTable = screen.getByRole('columnheader', { name: 'ORDER_NAME' }).closest('table');
    expect(rankingTable).not.toBeNull();
    expect(within(rankingTable as HTMLTableElement).queryByRole('columnheader', { name: 'Status' })).not.toBeInTheDocument();
    expect(screen.queryByText('In Transit: $250')).not.toBeInTheDocument();
    expect(screen.queryByText('Released: $750')).not.toBeInTheDocument();

    fireEvent.click(customerButton);

    await waitFor(() => expect(screen.getByTestId('dashboard-customer-detail-dialog')).toBeInTheDocument());
    const dialog = screen.getByTestId('dashboard-customer-detail-dialog');

    expect(within(dialog).getByText('Total Unpaid: $1,000')).toBeInTheDocument();
    expect(await within(dialog).findByText('Historical Orders')).toBeInTheDocument();
    expect(within(dialog).getByText('Recent Receipts')).toBeInTheDocument();
    expect(mockApiCall).toHaveBeenCalledWith(expect.stringContaining(
      'dashboard/customer-history-search?action=history&customerId=super-dt2',
    ));

    const releasedLabel = within(dialog).getByText('Released');
    const inTransitLabel = within(dialog).getByText('In Transit');

    expect(releasedLabel.compareDocumentPosition(inTransitLabel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(releasedLabel).toBeInTheDocument();
    expect(within(dialog).getByText('Subtotal: $250')).toBeInTheDocument();
    expect(within(dialog).getByText('SUPER DT2-10')).toBeInTheDocument();
    expect(inTransitLabel).toBeInTheDocument();
    expect(within(dialog).getByText('Subtotal: $750')).toBeInTheDocument();
    expect(within(dialog).getAllByText('SUPER DT2-09')).toHaveLength(2);
    expect(within(dialog).getByText('Days')).toBeInTheDocument();
    expect(within(dialog).getByText('7')).toBeInTheDocument();
  });

  it('opens released invoice order rows from the invoice number', async () => {
    await act(async () => {
      render(<Dashboard />);
    });

    fireEvent.click(await screen.findByRole('button', { name: 'L25MH090002' }));

    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    const dialog = screen.getByRole('dialog');
    const highOrder = within(dialog).getByText('SUPER DT2-09');
    const lowOrder = within(dialog).getByText('SUPER DT2-08');

    expect(within(dialog).getByText('ORDER_NAME')).toBeInTheDocument();
    expect(within(dialog).getByText('INV AMOUNT')).toBeInTheDocument();
    expect(within(dialog).getByText('OUT STANDING')).toBeInTheDocument();
    expect(highOrder.compareDocumentPosition(lowOrder) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(dialog).getByText('$1,500')).toBeInTheDocument();
    expect(within(dialog).getByText('$750')).toBeInTheDocument();
  });

  it('does not render hidden dashboard cards or empty sections', async () => {
    mockApiCall.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'dashboard?action=summary') return { success: true, data: makeSummary() };
      if (endpoint === 'settings?view=user-preferences') return {
        success: true,
        data: {
          imageCompressionEnabled: true,
          imageCompressionQualityFloor: 0.3,
          ocrTargetMaxKb: 500,
          dashboardLayout: {
            sections: [
              {
                id: 'summary',
                visible: true,
                cards: [
                  { id: 'invoice-balance', visible: false },
                  { id: 'pending-receipts', visible: false },
                  { id: 'waiting-swift', visible: false },
                  { id: 'pending-approvals', visible: false },
                ],
              },
              {
                id: 'analysis',
                visible: true,
                cards: [
                  { id: 'released-unpaid-invoices', visible: true },
                  { id: 'customer-outstanding-ranking', visible: false },
                ],
              },
              {
                id: 'recent',
                visible: true,
                cards: [
                  { id: 'recent-receipts', visible: false },
                  { id: 'recent-payment-details', visible: false },
                ],
              },
            ],
          },
        },
      };
      return { success: false };
    });

    await act(async () => {
      render(<Dashboard />);
    });

    expect(await screen.findByText('Released Unpaid Invoices')).toBeInTheDocument();
    expect(screen.queryByText(/Invoice Balance/)).not.toBeInTheDocument();
    expect(screen.queryByText('Customer Outstanding Ranking')).not.toBeInTheDocument();
    expect(screen.queryByText('recentReceipts')).not.toBeInTheDocument();
  });

  it('does not render per-card hide buttons on the dashboard page', async () => {
    mockApiCall.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'dashboard?action=summary') return { success: true, data: makeSummary() };
      if (endpoint === 'settings?view=user-preferences') return {
        success: true,
        data: {
          imageCompressionEnabled: true,
          imageCompressionQualityFloor: 0.3,
          ocrTargetMaxKb: 500,
          dashboardLayout: DEFAULT_DASHBOARD_LAYOUT,
        },
      };
      return { success: false };
    });

    await act(async () => {
      render(<Dashboard />);
    });

    expect(await screen.findByText(/Invoice Balance/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Hide / })).not.toBeInTheDocument();
    expect(mockApiCall).not.toHaveBeenCalledWith('settings', expect.anything());
  });

  it('renders the default-visible customer analytics card', async () => {
    await act(async () => {
      render(<Dashboard />);
    });

    expect(await screen.findByTestId('customer-analytics-card')).toBeInTheDocument();
  });

  it('searches visible customers only on submit and opens all ORDER_NAME history for one customer', async () => {
    mockApiCall.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'dashboard?action=summary') return { success: true, data: makeSummary() };
      if (endpoint === 'settings?view=user-preferences') return { success: true, data: { dashboardLayout: DEFAULT_DASHBOARD_LAYOUT } };
      if (endpoint === 'dashboard/customer-history-search?action=search&query=Mamadou') return {
        success: true,
        data: {
          query: 'Mamadou',
          items: [
            {
              customerId: 'customer-mab',
              mark: 'MAB',
              name: 'Mamadou Aliou Barry',
              orderNames: ['MAB-1', 'MARY'],
            },
            {
              customerId: 'customer-pikin',
              mark: 'PIKIN',
              name: 'Mamadou Dian Diallo',
              orderNames: ['PIKIN'],
            },
          ],
        },
      };
      if (endpoint === 'dashboard/customer-history-search?action=history&customerId=customer-mab&orderPage=1&orderPageSize=10&receiptPage=1&receiptPageSize=10') return {
        success: true,
        data: {
          customer: { id: 'customer-mab', mark: 'MAB', name: 'Mamadou Aliou Barry' },
          orderNames: ['MAB-1', 'MARY'],
          orders: [
            { id: 'order-mab', orderNo: 'MAB-1-10', invNo: 'INV-1', amount: 1000, outstanding: 250 },
            { id: 'order-mary', orderNo: 'MARY-01', invNo: 'INV-2', amount: 500, outstanding: 100 },
          ],
          orderPagination: { page: 1, pageSize: 10, totalItems: 2, totalPages: 1 },
          receipts: [{
            id: 'receipt-1', receiptNo: '0010001', orderNo: 'MARY-01', invNo: 'INV-2', boundInvNo: 'INV-2',
            usd: 400, status: 'RECEIVED', date: '2026-07-01', createdAt: '2026-07-02T08:00:00.000Z',
            imageUrl: '/upload/images/receipts/ocr/mary.jpg', imageName: 'mary.jpg', creatorName: 'User', creatorEmail: 'user@example.com',
          }],
          receiptPagination: { page: 1, pageSize: 10, totalItems: 1, totalPages: 1 },
          outstanding: {
            customerId: 'customer-mab',
            customerKey: 'customer:customer-mab',
            customerLabel: 'MAB-1 / MARY',
            customerMark: 'MAB-1 / MARY',
            totalOutstanding: 350,
            statusSubtotals: { released: 250, inTransit: 100 },
            orders: [
              {
                orderId: 'order-mab', orderNo: 'MAB-1-10', invNo: 'INV-1', outstanding: 250,
                statusGroup: 'RELEASED', releaseDate: '2026-07-01T00:00:00.000Z', daysSinceRelease: 32,
              },
              {
                orderId: 'order-mary', orderNo: 'MARY-01', invNo: 'INV-2', outstanding: 100,
                statusGroup: 'IN_TRANSIT', releaseDate: null, daysSinceRelease: null,
              },
            ],
          },
        },
      };
      return { success: false };
    });

    await act(async () => {
      render(<Dashboard />);
    });

    const card = await screen.findByTestId('dashboard-customer-history-search-card');
    fireEvent.change(within(card).getByLabelText('Customer search'), { target: { value: 'Mamadou' } });
    expect(mockApiCall).not.toHaveBeenCalledWith('dashboard/customer-history-search?action=search&query=Mamadou');
    fireEvent.click(within(card).getByRole('button', { name: 'Search' }));

    const results = await within(card).findByTestId('dashboard-customer-search-results');
    expect(results).toHaveClass('overflow-y-auto');
    expect(within(card).getByRole('button', { name: 'MAB' })).toHaveClass('text-blue-700');
    expect(within(card).getByRole('button', { name: 'MAB-1' })).toHaveClass('text-blue-700');
    expect(within(card).getByRole('button', { name: 'MARY' })).toHaveClass('text-blue-700');
    expect(within(card).getByRole('button', { name: 'Mamadou Aliou Barry' })).toHaveClass('text-blue-700');
    expect(within(card).getAllByRole('button', { name: 'PIKIN' })).toHaveLength(2);
    expect(within(card).queryByTestId('dashboard-card-pagination')).not.toBeInTheDocument();

    const mabRow = within(card).getByRole('button', { name: 'MAB' }).closest('tr');
    expect(mabRow).not.toBeNull();
    expect(within(mabRow as HTMLTableRowElement).getByRole('button', { name: 'MAB-1' })).toBeInTheDocument();
    expect(within(mabRow as HTMLTableRowElement).getByRole('button', { name: 'MARY' })).toBeInTheDocument();
    expect(within(mabRow as HTMLTableRowElement).getByRole('button', { name: 'Mamadou Aliou Barry' })).toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: 'MARY' }));

    const dialog = await screen.findByTestId('dashboard-customer-detail-dialog');
    expect(within(dialog).getByText(/MAB-1 \/ MARY/)).toBeInTheDocument();
    expect(await within(dialog).findByText('Total Unpaid: $350')).toBeInTheDocument();
    expect(within(dialog).getByText('Released')).toBeInTheDocument();
    expect(within(dialog).getByText('In Transit')).toBeInTheDocument();
    expect(within(dialog).getAllByText('MAB-1-10')).toHaveLength(2);
    expect(within(dialog).getAllByText('MARY-01').length).toBeGreaterThanOrEqual(2);
    expect(mockApiCall).toHaveBeenCalledWith('dashboard/customer-history-search?action=history&customerId=customer-mab&orderPage=1&orderPageSize=10&receiptPage=1&receiptPageSize=10');
    fireEvent.click(within(dialog).getByRole('button', { name: '0010001' }));
    expect(screen.getByAltText('Receipt image')).toHaveAttribute('src', '/api/receipt?action=preview-image&receiptId=receipt-1');
    expect(screen.getByRole('link', { name: 'View original' })).toHaveAttribute('href', '/api/upload-image?path=%2Fupload%2Fimages%2Freceipts%2Focr%2Fmary.jpg');
  });

  it('supports Enter search and shows an empty customer result without pagination', async () => {
    mockApiCall.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'dashboard?action=summary') return { success: true, data: makeSummary() };
      if (endpoint === 'settings?view=user-preferences') return { success: true, data: { dashboardLayout: DEFAULT_DASHBOARD_LAYOUT } };
      if (endpoint === 'dashboard/customer-history-search?action=search&query=UNKNOWN-01') return {
        success: true,
        data: { query: 'UNKNOWN-01', items: [] },
      };
      return { success: false };
    });

    await act(async () => {
      render(<Dashboard />);
    });

    const card = await screen.findByTestId('dashboard-customer-history-search-card');
    const input = within(card).getByLabelText('Customer search');
    fireEvent.change(input, { target: { value: 'UNKNOWN-01' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });

    expect(await within(card).findByText('No matching customers')).toBeInTheDocument();
    expect(within(card).queryByTestId('dashboard-card-pagination')).not.toBeInTheDocument();
    expect(mockApiCall).toHaveBeenCalledWith('dashboard/customer-history-search?action=search&query=UNKNOWN-01');
  });
});
