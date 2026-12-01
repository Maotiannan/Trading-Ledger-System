import { ticketDigest } from './receipt-generator-ticket';
import { buildReceiptGeneratorLayout } from './receipt-generator-layout';

const layout = buildReceiptGeneratorLayout({ receiptNo: '0010000', orderNo: 'TEST-1', invNo: 'INV',
  usdAmount: 100, balanceBefore: 250, customerMark: 'TEST', customerName: 'Synthetic', clientTel: null, dateText: '01/12/2026' });
test('the signature binds every rendered field, the linked parties and both resource IDs', () => {
  const ticket = { operatorId:'actor', id: 'session', receiptId: 'receipt', customerId: 'customer', orderId: 'order', layout };
  const digest = ticketDigest(ticket);
  for (const key of Object.keys(layout)) expect(ticketDigest({ ...ticket, layout: { ...layout, [key]: 'changed' } })).not.toBe(digest);
  for (const key of ['operatorId','id','receiptId','customerId','orderId']) expect(ticketDigest({ ...ticket, [key]: 'changed' })).not.toBe(digest);
  expect(ticketDigest(Object.assign({ createdAt: 'tomorrow' }, ticket))).toBe(digest);
});
