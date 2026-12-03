import { act, renderHook } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { apiCall, getErrorMessage } from '@/components/workspace/shared';
import { useReceiptGenerator } from './use-receipt-generator';
import { clearReceiptNoSuggestionCache } from '../receipt-no-suggestion-cache';

jest.mock('@/components/workspace/shared', () => ({
  apiCall: jest.fn(),
  getErrorMessage: jest.fn((error: unknown, fallback: string) => error instanceof Error ? error.message : fallback),
}));

jest.mock('../generator/signing-vault', () => ({ openVault: async () => ({
  owner:'actor', get: async () => null, put: async () => {}, assertOwner: () => {},
}) }));
const mockApiCall = apiCall as jest.Mock;
const mockGetErrorMessage = getErrorMessage as jest.Mock;
const globalWithBroadcastChannel = global as typeof globalThis & {
  BroadcastChannel: typeof BroadcastChannel | undefined;
};

class MockBroadcastChannel {
  addEventListener = jest.fn();
  removeEventListener = jest.fn();
  close = jest.fn();
  postMessage = jest.fn();
}

describe('useReceiptGenerator', () => {
  const tx = (zh: string, _en: string) => zh;
  const loadReceipts = jest.fn(async () => undefined);
  const setError = jest.fn();
  const originalMatchMedia = window.matchMedia;
  const originalBroadcastChannel = global.BroadcastChannel;

  beforeEach(() => {
    clearReceiptNoSuggestionCache();
    jest.clearAllMocks();
    jest.spyOn(crypto,'randomUUID').mockReturnValue('00000000-1111-4111-8111-000000000000');
    mockApiCall.mockReset();
    mockGetErrorMessage.mockClear();
    loadReceipts.mockClear();
    setError.mockClear();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: jest.fn().mockImplementation((query: string) => ({
        matches: query === '(max-width: 768px)',
        media: query,
        onchange: null,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        addListener: jest.fn(),
        removeListener: jest.fn(),
        dispatchEvent: jest.fn(),
      })),
    });
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36 SamsungBrowser/25.0',
    });
    globalWithBroadcastChannel.BroadcastChannel = MockBroadcastChannel as unknown as typeof BroadcastChannel;

  });

  afterAll(() => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
    globalWithBroadcastChannel.BroadcastChannel = originalBroadcastChannel;
  });

  it('does not keep reloading the receipt list after starting a mobile signing redirect', async () => {
    mockApiCall.mockResolvedValue({
      data: {
        signingPath: '/receipt-generator/session-mobile',
      },
    });
    const openSigningTargetImpl = jest.fn(() => ({ mode: 'redirect' as const, popupOpened: false }));

    const { result } = renderHook(() => useReceiptGenerator({ tx, loadReceipts, setError, openSigningTargetImpl }));

    await act(async () => {
      result.current.setShowGeneratorLaunch(true);
      result.current.setGeneratorOrderNo('MOBILE-01');
      result.current.setGeneratorUsdAmount('1234');
      result.current.setGeneratorPaymentMode('Virement');
      result.current.setGeneratorFraisStatus('Non payé');
    });

    await act(async () => {
      await result.current.createGeneratorSession();
    });

    expect(openSigningTargetImpl).toHaveBeenCalledWith('/receipt-generator/session-mobile');
    expect(mockApiCall).toHaveBeenCalledWith('receipt-generator', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        operatorId:'actor', operationId:'00000000-1111-4111-8111-000000000000', action: 'create-session',
        orderNo: 'MOBILE-01',
        usdAmount: 1234,
        paymentMode: 'Virement',
        fraisStatus: 'Non payé',
        paymentType: 'Standard',
        receivedBy: 'Mamadou Dian Diallo',
      }),
    }));
    expect(loadReceipts).not.toHaveBeenCalled();
    expect(result.current.showGeneratorLaunch).toBe(true);
    expect(result.current.generatorOrderNo).toBe('MOBILE-01');
  });

  it('reuses pending prefetch on open and discards a result from a different user', async () => {
    const a = Promise.withResolvers<{ data: { receiptNo: string } }>();
    const b = Promise.withResolvers<{ data: { receiptNo: string } }>();
    mockApiCall.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const { result, rerender } = renderHook(({ userId }) => useReceiptGenerator({
      tx, loadReceipts, setError, userId, canUseReceiptGenerator: true,
    }), { initialProps: { userId: 'a' } });

    await act(async () => { result.current.setShowGeneratorLaunch(true); });
    expect(result.current.generatorReceiptNo).toBe('');
    expect(mockApiCall).toHaveBeenCalledTimes(1);
    rerender({ userId: 'b' });
    expect(mockApiCall).toHaveBeenCalledTimes(2);
    await act(async () => { b.resolve({ data: { receiptNo: '0010102' } }); });
    expect(result.current.generatorReceiptNo).toBe('0010102');
    await act(async () => { a.resolve({ data: { receiptNo: '0010101' } }); });
    expect(result.current.generatorReceiptNo).toBe('0010102');
  });

  it('shows the prefetched suggestion on the first open render without another request', async () => {
    mockApiCall.mockResolvedValue({ data: { receiptNo: '0010123' } });
    const visibleNumbers: string[] = [];
    const { result } = renderHook(() => {
      const state = useReceiptGenerator({ tx, loadReceipts, setError, userId: 'actor', canUseReceiptGenerator: true });
      useLayoutEffect(() => {
        if (state.showGeneratorLaunch) visibleNumbers.push(state.generatorReceiptNo);
      }, [state.showGeneratorLaunch, state.generatorReceiptNo]);
      return state;
    });

    await act(async () => {});
    expect(mockApiCall).toHaveBeenCalledTimes(1);
    await act(async () => { result.current.setShowGeneratorLaunch(true); });
    expect(visibleNumbers[0]).toBe('0010123');
    expect(mockApiCall).toHaveBeenCalledTimes(1);
  });

  it('does not prefetch without generator permission', async () => {
    const { result } = renderHook(() => useReceiptGenerator({ tx, loadReceipts, setError, userId: 'user', canUseReceiptGenerator: false }));
    await act(async () => { result.current.setShowGeneratorLaunch(true); });
    expect(mockApiCall).not.toHaveBeenCalled();
  });

  it('clears a slow preview on signing creation without waiting for it and prefetches the next number on desktop', async () => {
    const slow = Promise.withResolvers<{ data: { receiptNo: string } }>();
    const promise = jest.fn().mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ data: { receiptNo: '0010102' } });
    mockApiCall.mockImplementation((endpoint: string) => endpoint.includes('next-receipt-no') ? promise()
      : Promise.resolve({ data: { signingPath: '/receipt-generator/session-desktop' } }));
    const openSigningTargetImpl = jest.fn(() => ({ mode: 'popup' as const, popupOpened: true }));
    const { result } = renderHook(() => useReceiptGenerator({
      tx, loadReceipts, setError, userId: 'actor', canUseReceiptGenerator: true, openSigningTargetImpl,
    }));
    act(() => {
      result.current.setShowGeneratorLaunch(true);
      result.current.setGeneratorOrderNo('DEMO-01');
      result.current.setGeneratorUsdAmount('100');
    });
    expect(result.current.generatorReceiptNo).toBe('');
    await act(async () => { await result.current.createGeneratorSession(); });
    expect(openSigningTargetImpl).toHaveBeenCalledWith('/receipt-generator/session-desktop');
    expect(promise).toHaveBeenCalledTimes(2);
    await act(async () => { slow.resolve({ data: { receiptNo: '0010101' } }); });
    await act(async () => { result.current.setShowGeneratorLaunch(true); });
    expect(result.current.generatorReceiptNo).toBe('0010102');
    expect(promise).toHaveBeenCalledTimes(2);
  });

  it('lets the server assign the receipt number when creating a signing session', async () => {
    mockApiCall.mockResolvedValue({
      data: {
        signingPath: '/receipt-generator/session-custom',
      },
    });
    const openSigningTargetImpl = jest.fn(() => ({ mode: 'popup' as const, popupOpened: true }));

    const { result } = renderHook(() => useReceiptGenerator({ tx, loadReceipts, setError, openSigningTargetImpl }));

    await act(async () => {
      result.current.setShowGeneratorLaunch(true);
      result.current.setGeneratorOrderNo('PIKIN-20');
      result.current.setGeneratorUsdAmount('2500');
    });

    await act(async () => {
      await result.current.createGeneratorSession();
    });

    expect(mockApiCall).toHaveBeenCalledWith('receipt-generator', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        operatorId:'actor', operationId:'00000000-1111-4111-8111-000000000000', action: 'create-session',
        orderNo: 'PIKIN-20',
        usdAmount: 2500,
        paymentMode: 'Espèces',
        fraisStatus: 'Payé',
        paymentType: 'Standard',
        receivedBy: 'Mamadou Dian Diallo',
      }),
    }));
  });

  it('posts selected payment type and receiver when creating a signing session', async () => {
    mockApiCall.mockResolvedValue({
      data: {
        signingPath: '/receipt-generator/session-deposit',
      },
    });
    const openSigningTargetImpl = jest.fn(() => ({ mode: 'popup' as const, popupOpened: true }));

    const { result } = renderHook(() => useReceiptGenerator({ tx, loadReceipts, setError, openSigningTargetImpl }));

    await act(async () => {
      result.current.setShowGeneratorLaunch(true);
      result.current.setGeneratorOrderNo('SDT-02');
      result.current.setGeneratorUsdAmount('500');
      result.current.setGeneratorPaymentType('Deposit');
      result.current.setGeneratorReceivedBy('Transferred via bank account');
    });

    await act(async () => {
      await result.current.createGeneratorSession();
    });

    expect(mockApiCall).toHaveBeenCalledWith('receipt-generator', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        operatorId:'actor', operationId:'00000000-1111-4111-8111-000000000000', action: 'create-session',
        orderNo: 'SDT-02',
        usdAmount: 500,
        paymentMode: 'Espèces',
        fraisStatus: 'Payé',
        paymentType: 'Deposit',
        receivedBy: 'Transferred via bank account',
      }),
    }));
  });

  it('replaces generator ORDER NO with the full matched composite order from context', async () => {
    jest.useFakeTimers();
    mockApiCall.mockResolvedValue({
      data: {
        orderNo: 'AB-13B/AB-12B',
        invNo: 'L25MH060992C',
        customer: { id: 'customer-ab', mark: 'AB', name: 'Abdoulaye Barry', phone: '+224 664 51 79 52' },
        balanceBefore: 10000,
        preview: { balanceAfter: 6800 },
      },
    });
    const { result } = renderHook(() => useReceiptGenerator({ tx, loadReceipts, setError }));

    await act(async () => {
      result.current.setShowGeneratorLaunch(true);
      result.current.setGeneratorOrderNo('AB-13B');
      result.current.setGeneratorUsdAmount('3200');
    });

    await act(async () => {
      jest.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.generatorOrderNo).toBe('AB-13B/AB-12B');
    expect(result.current.generatorContext?.invNo).toBe('L25MH060992C');
    jest.useRealTimers();
  });

  it('auto-fills payment type from the order context suggestion', async () => {
    jest.useFakeTimers();
    mockApiCall.mockResolvedValue({
      data: {
        orderNo: 'FULL-01',
        invNo: 'INV-FULL',
        customer: { id: 'customer-full', mark: 'FULL', name: 'Full Customer', phone: '620000001' },
        balanceBefore: 2500,
        suggestedPaymentType: 'Full',
        preview: { balanceAfter: 0 },
      },
    });
    const { result } = renderHook(() => useReceiptGenerator({ tx, loadReceipts, setError }));

    await act(async () => {
      result.current.setShowGeneratorLaunch(true);
      result.current.setGeneratorOrderNo('FULL-01');
      result.current.setGeneratorUsdAmount('2500');
    });

    await act(async () => {
      jest.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.generatorPaymentType).toBe('Full');
    jest.useRealTimers();
  });

  it('does not overwrite a manually selected payment type with a later context suggestion', async () => {
    jest.useFakeTimers();
    mockApiCall.mockResolvedValue({
      data: {
        orderNo: 'FULL-01',
        invNo: 'INV-FULL',
        customer: { id: 'customer-full', mark: 'FULL', name: 'Full Customer', phone: '620000001' },
        balanceBefore: 2500,
        suggestedPaymentType: 'Full',
        preview: { balanceAfter: 0 },
      },
    });
    const { result } = renderHook(() => useReceiptGenerator({ tx, loadReceipts, setError }));

    await act(async () => {
      result.current.setShowGeneratorLaunch(true);
      result.current.setGeneratorOrderNo('FULL-01');
      result.current.setGeneratorUsdAmount('2500');
      result.current.setGeneratorPaymentType('Deposit');
    });

    await act(async () => {
      jest.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.generatorPaymentType).toBe('Deposit');
    jest.useRealTimers();
  });
});
