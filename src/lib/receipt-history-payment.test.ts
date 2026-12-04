import { projectReceiptHistoryPayment } from './receipt-history-payment';

const source = { receiptNo: 'ORIG-001', managedById: 'branch-a', createdBy: 'root' };
const receipt = { usd: '100.25', status: 'SR_Received', orderId: 'own-order' };
const transfer = { state: 'COMPLETED', sourceReceipt: source };

it.each([
  [{ status: 'SIGNING_PENDING' }, 'SIGNING_PENDING', 0, 0],
  [{ generatedByBalanceTransfer: { ...transfer, state: 'VOIDED' } }, 'VOIDED', 0, 0],
  [{ outgoingBalanceTransfers: [{ amount: '40.02' }] }, 'PARTIALLY_TRANSFERRED', 60.23, 100.25],
  [{ status: 'TRANSFERRED', outgoingBalanceTransfers: [{ amount: '100.25' }] }, 'TRANSFERRED', 0, 100.25],
  [{ generatedByBalanceTransfer: transfer }, 'SR_Received', 100.25, 0],
  [{ orderId: null }, 'SR_Received', 0, 100.25],
] as const)('separates original, order contribution and incoming funds: %j', (input, displayStatus, applied, cashInflowAmount) => {
  expect(projectReceiptHistoryPayment({ ...receipt, ...input, outgoingBalanceTransfers:
    'outgoingBalanceTransfers' in input ? [...input.outgoingBalanceTransfers] : [] }, ['branch-a']))
    .toMatchObject({ originalReceiptAmount: 100.25, displayStatus, appliedToOrderAmount: applied, cashInflowAmount });
});

it('returns only an authorized source receipt number and no source metadata', () => {
  const input = { ...receipt, generatedByBalanceTransfer: transfer };
  expect(projectReceiptHistoryPayment(input, ['branch-a'])).toMatchObject({
    paymentSource: 'BALANCE_TRANSFER', transferSourceReceiptNo: 'ORIG-001',
  });
  const restricted = projectReceiptHistoryPayment(input, ['branch-b', 'root']);
  expect(restricted).toMatchObject({ paymentSource: 'BALANCE_TRANSFER', transferSourceReceiptNo: null });
  expect(JSON.stringify(restricted)).not.toMatch(/ORIG-001|branch-a|managedById|sourceReceiptId/);
});

it('does not treat an unlinked historical transfer as new incoming funds', () => {
  expect(projectReceiptHistoryPayment({ ...receipt, receiptNo: 'TRANSFER-123' }, ['branch-a'])).toMatchObject({
    paymentSource: 'BALANCE_TRANSFER', transferSourceReceiptNo: null, originalReceiptAmount: 100.25,
    appliedToOrderAmount: 100.25, cashInflowAmount: 0,
  });
});

it('reports only active applied allocations to the receipt order, preserving fresh funding once', () => {
  const funding = { id: 'funded', active: true, allocations: [
    { amount: '23.45', orderId: 'own-order' },
    { amount: '50.00', orderId: 'another-order' },
  ] };
  expect(projectReceiptHistoryPayment({ ...receipt, funding }, ['branch-a'])).toMatchObject({
    paymentSource: 'PREPAYMENT_FUNDING', appliedToOrderAmount: 23.45, cashInflowAmount: 100.25,
  });
  expect(projectReceiptHistoryPayment({ ...receipt, funding: { ...funding, active: false } }, ['branch-a']).appliedToOrderAmount).toBe(0);
});
