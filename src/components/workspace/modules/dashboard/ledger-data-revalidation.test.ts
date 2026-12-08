import { readCustomerHistoryCache, makeCustomerHistoryCacheKey, rememberCustomerHistory } from './customer-history-cache';
import { readDashboardSummaryCache, rememberDashboardSummary } from './dashboard-summary-cache';
import { invalidateAfterLedgerWrite, invalidateLedgerData, ledgerDataRevision, revalidateLedgerData } from './ledger-data-revalidation';

it('joins only requests for the same account, query and data revision', async () => {
  const pending = Promise.resolve('old');
  const request = jest.fn(() => pending);
  const first = revalidateLedgerData('operator-a:summary', request);
  expect(revalidateLedgerData('operator-a:summary', request)).toBe(first);
  expect(revalidateLedgerData('operator-b:summary', request)).not.toBe(first);
  invalidateLedgerData();
  expect(revalidateLedgerData('operator-a:summary', request)).not.toBe(first);
  expect(request).toHaveBeenCalledTimes(3);
  await first;
});

it('clears both caches for successful date edits or approval, not failed writes or requests awaiting approval', () => {
  const key = makeCustomerHistoryCacheKey({ userId: 'a', customerId: 'b', orderPage: 1, orderPageSize: 10, receiptPage: 1, receiptPageSize: 10 });
  rememberDashboardSummary('a', { old: true });
  rememberCustomerHistory(key, { orders: [], receipts: [] });
  const revision = ledgerDataRevision();
  const dateChange = JSON.stringify({ action: 'updateInvoiceDates' });
  invalidateAfterLedgerWrite('invoice', 'PUT', dateChange, { success: false });
  invalidateAfterLedgerWrite('receipt', 'POST', JSON.stringify({ action: 'request-edit' }), { success: true });
  invalidateAfterLedgerWrite('swift', 'POST', JSON.stringify({ action: 'review-edit', decision: 'reject' }), { success: true });
  expect(ledgerDataRevision()).toBe(revision);
  expect(readDashboardSummaryCache('a')).not.toBeNull();
  expect(readCustomerHistoryCache(key)).not.toBeNull();

  invalidateAfterLedgerWrite('invoice', 'PUT', dateChange, { success: true });
  expect(ledgerDataRevision()).toBe(revision + 1);
  expect(readDashboardSummaryCache('a')).toBeNull();
  expect(readCustomerHistoryCache(key)).toBeNull();

  invalidateAfterLedgerWrite('swift', 'POST', JSON.stringify({ action: 'review-edit', decision: 'approve' }), { success: true });
  expect(ledgerDataRevision()).toBe(revision + 2);
});
