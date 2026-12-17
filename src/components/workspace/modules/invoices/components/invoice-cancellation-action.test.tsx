import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Invoice } from '@/lib/store';
import { InvoiceCancellationAction } from './invoice-cancellation-action';

jest.mock('../../dashboard/ledger-data-revalidation', () => ({ invalidateLedgerData: jest.fn() }));
jest.mock('@/hooks/use-toast', () => ({ toast: jest.fn() }));

const originalFetch = global.fetch;
const request = jest.fn();
const revision = 'a'.repeat(64);
const invoice = { id: 'invoice', invNo: 'INV-LOCAL', source: { revision } } as Invoice;
const changed = jest.fn();
const setup = () => {
  global.fetch = request;
  render(<InvoiceCancellationAction invoice={invoice} onChanged={changed} tx={zh => zh} />);
  fireEvent.click(screen.getByRole('button', { name: /核验并撤销/ }));
};
afterEach(() => { global.fetch = originalFetch; request.mockReset(); changed.mockReset(); });

it('shows the current number and exact amount before confirmation and reuses an uncertain request', async () => {
  request.mockImplementation(async (_path, init) => {
    const input = JSON.parse(init.body);
    if (request.mock.calls.length === 2) throw Error('lost response');
    const data = input.expectedRevision ? { status: 'CANCELLED', receiptId: 'r' }
      : { status: 'READY', ledgerInvoiceNo: 'INV-LOCAL', receivableAmount: '120.01', depositReturnAmount: '32.78', unassociatedReturnAmount: '10.00' };
    return { ok: true, json: async () => ({ data: { ...data, requestId: input.requestId, ledgerRevision: 'b'.repeat(64) } }) };
  });
  setup();
  expect(await screen.findByText(/USD 120.01/)).toHaveTextContent('INV-LOCAL');
  expect(screen.getByText(/USD 120.01/)).toHaveTextContent('USD 32.78');
  expect(screen.getByText(/USD 120.01/)).toHaveTextContent('USD 10.00');
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '确认撤销整张账单' }));
  fireEvent.click(await screen.findByRole('button', { name: '重试原请求' }));
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(request.mock.calls[1][1].body).toBe(request.mock.calls[2][1].body);
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
    ...JSON.parse(request.mock.calls[0][1].body), expectedRevision: 'b'.repeat(64),
  });
});
it('accepts legacy previews with both return amounts omitted, showing the invoice total before credits', async () => {
  request.mockImplementation(async (_path, init) => ({ ok: true, json: async () => ({ data: {
    status: 'READY', requestId: JSON.parse(init.body).requestId, ledgerRevision: revision,
    ledgerInvoiceNo: 'INV-LOCAL', receivableAmount: '120.01',
  } }) }));
  setup();
  const summary = await screen.findByText(/账单总额（抵扣前）/);
  expect(summary).toHaveTextContent('USD 120.01');
  expect(summary.textContent?.match(/USD 0\.00/g)).toHaveLength(2);
  expect(screen.getByRole('button', { name: '确认撤销整张账单' })).toBeEnabled();
});

it.each([['SOURCE_PRESENT', '原发票仍在'], ['FUNDS_LINKED', '待签'], ['SOURCE_UNKNOWN', '没有明确']])(
  'does not offer a destructive action for %s', async (code, text) => {
    request.mockResolvedValue({ ok: true, json: async () => ({ data: { status: 'BLOCKED', reasonCodes: [code] } }) });
    setup();
    expect(await screen.findByText(new RegExp(text))).toBeVisible();
    expect(screen.queryByRole('button', { name: '确认撤销整张账单' })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

it.each([{ depositReturnAmount: '20.00' }, { depositReturnAmount: '-2.00', unassociatedReturnAmount: '0.00' }])(
  'blocks incomplete or malformed returns %o', async amounts => {
    request.mockImplementation(async (_path, init) => ({ ok: true, json: async () => ({ data: {
      status: 'READY', requestId: JSON.parse(init.body).requestId, ledgerRevision: revision,
      ledgerInvoiceNo: 'INV-LOCAL', receivableAmount: '120.01', ...amounts,
    } }) }));
    setup();
    expect(await screen.findByText(/未执行撤销/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '确认撤销整张账单' })).toBeNull();
  });
