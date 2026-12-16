import { fireEvent, render, screen } from '@testing-library/react';
import { InvoiceList } from './invoice-list';

jest.mock('./deposit-pool-table', () => ({ DepositPoolTable: () => null }));
jest.mock('./invoice-source-actions', () => ({ InvoiceSourceActions: () => null }));
jest.mock('./invoice-rename-action', () => ({ InvoiceRenameAction: () => null }));

function setup(canDelete = true, source = false) {
  const invoice = { id: 'i', invNo: 'INV-01', invAmount: 20, invBalance: 20, deleteRevision: 'abc',
    source: source ? { provider: 'MUCONT' } : undefined,
    orders: [{ id: 'o', orderNo: 'TEST-01', amount: 20, orderBalance: 20 }] };
  const props = { invoices: [invoice], isManager: true, isAdmin: true, canDelete, expandedInvoices: new Set(['i']),
    branchAdminOptions: [], invoiceBranchAdminSelections: {}, tx: (zh: string) => zh,
    onToggleInvoice: jest.fn(), onDeleteOrder: jest.fn(), onDeleteInvoice: jest.fn() };
  render(<InvoiceList {...props as unknown as React.ComponentProps<typeof InvoiceList>} />);
  return { invoice, props };
}

it('keeps row and card deletes distinct from toggling', () => {
  const { invoice, props } = setup();
  fireEvent.click(screen.getByRole('button', { name: '删除整张账单 INV-01' }));
  expect(props.onDeleteInvoice).toHaveBeenCalledWith(invoice);
  expect(props.onToggleInvoice).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '删除订单 TEST-01' }));
  expect(props.onDeleteOrder).toHaveBeenCalledWith('o', invoice, 'TEST-01');
});

it('hides both deletes without permission', () => {
  setup(false);
  expect(screen.queryByRole('button', { name: /删除/ })).toBeNull();
});

it('explains why source records are protected without sending a delete', () => {
  const alert = jest.spyOn(window, 'alert').mockImplementation(() => {});
  const { props } = setup(true, true);
  fireEvent.click(screen.getByRole('button', { name: /删除整张账单.*MuCont/ }));
  expect(alert).toHaveBeenCalledWith(expect.stringContaining('MuCont'));
  expect(props.onDeleteInvoice).not.toHaveBeenCalled();
  alert.mockRestore();
});
