import { apiCall } from '@/components/workspace/shared';
import {
  clearReceiptNoSuggestionCache,
  invalidateReceiptNoSuggestion,
  loadReceiptNoSuggestion,
  readReceiptNoSuggestion,
  setReceiptNoSuggestionAccount,
} from './receipt-no-suggestion-cache';

jest.mock('@/components/workspace/shared', () => ({ apiCall: jest.fn() }));
const request = jest.mocked(apiCall);
const result = (receiptNo: string) => ({ data: { receiptNo } });

beforeEach(() => {
  request.mockReset();
  clearReceiptNoSuggestionCache();
  setReceiptNoSuggestionAccount('a');
});

afterEach(() => jest.restoreAllMocks());

it('shares an in-flight request, then reuses the value until the TTL expires', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
  request.mockResolvedValueOnce(result('0010101')).mockResolvedValueOnce(result('0010102'));
  const first = loadReceiptNoSuggestion('a');
  expect(loadReceiptNoSuggestion('a')).toBe(first);
  expect(request).toHaveBeenCalledTimes(1);
  await expect(first).resolves.toBe('0010101');
  now.mockReturnValue(30_999);
  await expect(loadReceiptNoSuggestion('a')).resolves.toBe('0010101');
  expect(request).toHaveBeenCalledTimes(1);
  now.mockReturnValue(31_000);
  expect(readReceiptNoSuggestion('a')).toBeNull();
  await expect(loadReceiptNoSuggestion('a')).resolves.toBe('0010102');
  expect(request).toHaveBeenCalledTimes(2);
});

it('does not let an invalidated response overwrite the snapshot or clear the replacement request', async () => {
  const old = Promise.withResolvers<ReturnType<typeof result>>();
  const replacement = Promise.withResolvers<ReturnType<typeof result>>();
  request.mockReturnValueOnce(old.promise).mockReturnValueOnce(replacement.promise);
  const ignored = loadReceiptNoSuggestion('a');
  invalidateReceiptNoSuggestion('a');
  const next = loadReceiptNoSuggestion('a');
  old.resolve(result('0010101'));
  await expect(ignored).resolves.toBeNull();
  expect(loadReceiptNoSuggestion('a')).toBe(next);
  replacement.resolve(result('0010102'));
  await expect(next).resolves.toBe('0010102');
  expect(readReceiptNoSuggestion('a')).toBe('0010102');
});

it('isolates an account switch and drops an in-flight result after logout and sign-in with the same ID', async () => {
  const a = Promise.withResolvers<ReturnType<typeof result>>();
  const b = Promise.withResolvers<ReturnType<typeof result>>();
  request.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  const ignoredA = loadReceiptNoSuggestion('a');
  setReceiptNoSuggestionAccount('b');
  const ignoredB = loadReceiptNoSuggestion('b');
  a.resolve(result('0010101'));
  await expect(ignoredA).resolves.toBeNull();
  await expect(loadReceiptNoSuggestion('a')).resolves.toBeNull();
  expect(loadReceiptNoSuggestion('b')).toBe(ignoredB);

  clearReceiptNoSuggestionCache();
  setReceiptNoSuggestionAccount('b');
  b.resolve(result('0010102'));
  await expect(ignoredB).resolves.toBeNull();
  expect(readReceiptNoSuggestion('b')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it('does not cache a failed prefetch and allows the next attempt', async () => {
  request.mockRejectedValueOnce(new Error('Network unavailable')).mockResolvedValueOnce(result('0010101'));
  await expect(loadReceiptNoSuggestion('a')).resolves.toBeNull();
  expect(readReceiptNoSuggestion('a')).toBeNull();
  await expect(loadReceiptNoSuggestion('a')).resolves.toBe('0010101');
});
