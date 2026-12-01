import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SigningView } from './signing-view';
import { apiCall, apiUploadCall } from '@/components/workspace/api/client';

jest.mock('./signing-vault', () => ({
  openVault:async () => ({owner:'actor', assertOwner:()=>{}, keys:()=>[], put:async()=>{}, remove:()=>{}}),
  vaultIdentity:()=>({owner:'actor'}),
}));
jest.mock('next/navigation', () => ({
  useRouter: jest.fn(() => ({ replace: jest.fn() })),
}));

jest.mock('@/components/workspace/api/client', () => ({
  apiCall: jest.fn(),
  apiUploadCall: jest.fn(),
  getErrorMessage: jest.fn((error: unknown, fallback: string) => error instanceof Error ? error.message : fallback),
}));

const exportBlobMock = jest.fn(async () => new Blob(['png'], { type: 'image/png' }));

jest.mock('./receipt-canvas', () => ({
  ReceiptCanvas: React.forwardRef(function MockReceiptCanvas(_props: unknown, ref) {
    React.useImperativeHandle(ref, () => ({
      exportBlob: exportBlobMock,
    }));
    return <div data-testid="receipt-canvas" />;
  }),
}));

jest.mock('./signature-pad', () => ({
  SignaturePad: ({ label, value, onChange, showRotateControls = false, showClearButton = true, hideHeader = false }: any) => (
    <div data-testid="signature-pad-mock">
      {!hideHeader ? <div>{label}</div> : <div>HEADER-HIDDEN</div>}
      <div data-testid="signature-pad-value">{value || 'EMPTY'}</div>
      {showRotateControls ? <div>ROTATE-CONTROLS</div> : null}
      {showClearButton ? <button type="button" onClick={() => onChange(null)}>Clear inline</button> : null}
      <button type="button" onClick={() => onChange('data:image/png;base64,c2lnbmVk')}>Draw</button>
    </div>
  ),
}));

jest.mock('./mobile-orientation-hint', () => ({
  MobileOrientationHint: ({ visible }: { visible: boolean }) => visible ? <div data-testid="mobile-orientation-hint" /> : null,
}));

describe('SigningView mobile signature flow', () => {
  const requestFullscreen = jest.fn().mockResolvedValue(undefined);
  const lockOrientation = jest.fn().mockResolvedValue(undefined);
  const sessionPayload = {
    data: {
      id: 'session-1',
      receiptId: 'receipt-1',
      receiptNo: '0001000',
      status: 'PENDING',
      canFinalize: true, operatorId:'actor', ticketDigest:'synthetic-ticket',
      layout: {
        receiptNo: '0001000',
        dateText: '27/04/2026',
        orderNo: 'Big Alpha-07',
        invNo: 'L25MH060523',
        customerMark: 'Big Alpha',
        customerCompanyName: 'Alpha Trading SARL',
        customerName: 'Alpha Oumar Diallo',
        clientName: 'Alpha Oumar Diallo "Big Alpha"',
        clientTel: '628 38 63 63',
        usdAmount: 2500,
        amountInWords: 'Two Thousand Five Hundred USD Only',
        motif: 'Payment for L25MH060523 Big Alpha-07',
        balanceBefore: 34660,
        balanceAfter: 32160,
        resteAPayer: '$34,660 - $2,500 = $32,160#',
        paymentMode: 'Espèces',
        fraisStatus: 'Payé',
        paymentType: 'Standard',
        receivedBy: 'Mamadou Dian Diallo',
      },
    },
  };

  const tx = (zh: string, en: string) => `${zh}|${en}`;
  const mockApiCall = apiCall as jest.Mock;
  const mockApiUploadCall = apiUploadCall as jest.Mock;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    jest.clearAllMocks();
    mockApiCall.mockResolvedValue(sessionPayload);
    exportBlobMock.mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      configurable: true,
      writable: true,
      value: requestFullscreen,
    });
    Object.defineProperty(window.screen, 'orientation', {
      configurable: true,
      writable: true,
      value: { lock: lockOrientation },
    });
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: query === '(max-width: 768px)',
      media: query,
      onchange: null,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      addListener: jest.fn(),
      removeListener: jest.fn(),
      dispatchEvent: jest.fn(),
    }));
    mockApiUploadCall.mockResolvedValue({ success: true, data:{sessionId:'session-1',receiptId:'receipt-1',imageUrl:'/upload/images/test.png'} });
  });

  afterAll(() => {
    window.matchMedia = originalMatchMedia;
  });

  it('shows one focused mobile signing mode at a time instead of two inline pads', async () => {
    render(<SigningView sessionId="session-1" tx={tx} />);

    await screen.findByText('签名收据|Signed Receipt');

    expect(screen.queryByTestId('receiver-signature-pad')).not.toBeInTheDocument();
    expect(screen.queryByTestId('payer-signature-pad')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '开始收款方签名|Start receiver signature' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '开始付款方签名|Start payer signature' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '开始收款方签名|Start receiver signature' }));

    const mobileMode = screen.getByTestId('mobile-signature-mode');
    expect(mobileMode).toBeInTheDocument();
    expect(within(mobileMode).getByTestId('mobile-signature-mode-title')).toHaveTextContent('收款方签名|Receiver signature');
    expect(within(mobileMode).queryByText('付款方签名|Payer signature')).not.toBeInTheDocument();
    expect(within(mobileMode).queryByText('ROTATE-CONTROLS')).not.toBeInTheDocument();
    expect(within(mobileMode).getByText('HEADER-HIDDEN')).toBeInTheDocument();
    expect(within(mobileMode).getByTestId('mobile-signature-watermark')).toHaveTextContent('Signature in the highlighted area');

    fireEvent.click(within(mobileMode).getByRole('button', { name: '全屏|Fullscreen' }));

    await waitFor(() => {
      expect(requestFullscreen).toHaveBeenCalled();
      expect(lockOrientation).toHaveBeenCalledWith('landscape');
    });

    fireEvent.click(within(mobileMode).getByRole('button', { name: 'Draw' }));
    fireEvent.click(within(mobileMode).getByRole('button', { name: '完成|Complete' }));

    await waitFor(() => {
      expect(screen.queryByTestId('mobile-signature-mode')).not.toBeInTheDocument();
    });

    expect(await screen.findByText('已签名|Signed')).toBeInTheDocument();
  });

  it('supports back and clear actions inside focused mobile signing mode', async () => {
    render(<SigningView sessionId="session-1" tx={tx} />);

    await screen.findByText('签名收据|Signed Receipt');

    fireEvent.click(screen.getByRole('button', { name: '开始付款方签名|Start payer signature' }));
    const mobileMode = screen.getByTestId('mobile-signature-mode');
    fireEvent.click(within(mobileMode).getByRole('button', { name: 'Draw' }));
    fireEvent.click(within(mobileMode).getByRole('button', { name: '清除|Clear' }));

    expect(within(mobileMode).getByTestId('signature-pad-value')).toHaveTextContent('EMPTY');

    fireEvent.click(within(mobileMode).getByRole('button', { name: '返回|Back' }));

    await waitFor(() => {
      expect(screen.queryByTestId('mobile-signature-mode')).not.toBeInTheDocument();
    });

    expect(screen.getByRole('button', { name: '开始付款方签名|Start payer signature' })).toBeInTheDocument();
  });

  it('keeps an unconfirmed mobile signature draft when backing out and reopening', async () => {
    render(<SigningView sessionId="session-1" tx={tx} />);

    await screen.findByText('签名收据|Signed Receipt');

    fireEvent.click(screen.getByRole('button', { name: '开始收款方签名|Start receiver signature' }));
    let mobileMode = screen.getByTestId('mobile-signature-mode');
    fireEvent.click(within(mobileMode).getByRole('button', { name: 'Draw' }));
    expect(within(mobileMode).getByTestId('signature-pad-value')).toHaveTextContent('data:image/png;base64,c2lnbmVk');

    fireEvent.click(within(mobileMode).getByRole('button', { name: '返回|Back' }));
    await waitFor(() => {
      expect(screen.queryByTestId('mobile-signature-mode')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '开始收款方签名|Start receiver signature' }));
    mobileMode = screen.getByTestId('mobile-signature-mode');
    expect(within(mobileMode).getByTestId('signature-pad-value')).toHaveTextContent('data:image/png;base64,c2lnbmVk');
  });

  it('keeps a confirmed payment final when its official image cannot be downloaded', async () => {
    render(<SigningView sessionId="session-1" tx={tx} />);

    await screen.findByText('签名收据|Signed Receipt');

    fireEvent.click(screen.getByRole('button', { name: '开始收款方签名|Start receiver signature' }));
    fireEvent.click(screen.getByRole('button', { name: 'Draw' }));
    fireEvent.click(screen.getByRole('button', { name: '完成|Complete' }));

    fireEvent.click(screen.getByRole('button', { name: '开始付款方签名|Start payer signature' }));
    fireEvent.click(screen.getByRole('button', { name: 'Draw' }));
    fireEvent.click(screen.getByRole('button', { name: '完成|Complete' }));

    await waitFor(() => expect(screen.getAllByText('已签名|Signed')).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: '确认并生成收据|Confirm and generate receipt' }));

    await waitFor(() => {
      expect(exportBlobMock).toHaveBeenCalled();
      expect(mockApiUploadCall).toHaveBeenCalledTimes(1);
    });
    expect(mockApiUploadCall).toHaveBeenCalledWith('receipt-generator', expect.any(FormData), expect.objectContaining({
      method: 'POST',
      idleTimeoutMs: 15_000,
      hardTimeoutMs: 120_000,
    }));
    expect(await screen.findByText(/Payment recorded\. Use Download recorded receipt/)).toBeInTheDocument();
    expect(screen.getByRole('link', {name:/Download recorded receipt/})).toHaveAttribute('href', expect.stringContaining('test.png'));
    expect(screen.getByRole('button', {name:/Confirm and generate receipt/})).toBeDisabled();
  });

  it('keeps the desktop signing column constrained instead of stretching with the preview column', async () => {
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      addListener: jest.fn(),
      removeListener: jest.fn(),
      dispatchEvent: jest.fn(),
    }));

    const { container } = render(<SigningView sessionId="session-1" tx={tx} />);
    await screen.findByText('签名收据|Signed Receipt');

    const grid = container.querySelector('.grid');
    expect(grid).not.toBeNull();
    expect(grid?.className).toContain('items-start');
  });
});
