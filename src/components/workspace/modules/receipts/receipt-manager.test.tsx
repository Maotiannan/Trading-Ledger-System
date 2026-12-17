import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReceiptManager } from './receipt-manager';
import { apiCall, useLatestRequestGuard, useUiText } from '@/components/workspace/shared';
import { useStore } from '@/lib/store';
import { useLocale } from 'next-intl';
import {
  useReceiptActions,
  useReceiptCustomerLookup,
  useReceiptForms,
  useReceiptGenerator,
} from './hooks';
import type { ReceiptListProps } from './components/receipt-list';
import type { ReceiptEditDialogProps } from './components/receipt-edit-dialog';

jest.mock('@/components/workspace/shared', () => ({
  apiCall: jest.fn(async () => ({ success: true, data: [] })),
  getDisplayImageUrl: jest.fn((value: string) => value),
  peekPrefetchedApiResult: jest.fn(() => null),
  rememberPrefetchedApiResult: jest.fn(),
  useLatestRequestGuard: jest.fn(),
  useUiText: jest.fn(),
}));

jest.mock('@/lib/store', () => ({
  useStore: jest.fn(),
}));

jest.mock('next-intl', () => ({
  useLocale: jest.fn(),
}));

jest.mock('./hooks', () => ({
  useReceiptCustomerLookup: jest.fn(),
  useReceiptForms: jest.fn(),
  useReceiptActions: jest.fn(),
  useReceiptGenerator: jest.fn(),
}));

jest.mock('./components', () => ({
  ReceiptDirectCreateDialog: () => null,
  ReceiptDirectImageConfirmDialog: () => null,
  ReceiptEditDialog: (props: ReceiptEditDialogProps) => {
    (globalThis as { __receiptEditDialogProps?: ReceiptEditDialogProps }).__receiptEditDialogProps = props;
    return null;
  },
  ReceiptGeneratorLaunchDialog: () => null,
  ReceiptImagePreviewDialog: () => null,
  ReceiptList: (props: ReceiptListProps) => {
    (globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps = props;
    return (
      <select
        aria-label="每页条数"
        value={String(props.pageSize)}
        onChange={(event) => props.onPageSizeChange(Number(event.target.value))}
      >
        {props.pageSizeOptions.map((size) => (
          <option key={size} value={size}>{size}</option>
        ))}
      </select>
    );
  },
  ReceiptUploadDialog: () => null,
}));

const mockApiCall = apiCall as jest.Mock;
const mockUseLatestRequestGuard = useLatestRequestGuard as jest.Mock;
const mockUseUiText = useUiText as jest.Mock;
const mockUseStore = useStore as unknown as jest.Mock;
const mockUseLocale = useLocale as jest.Mock;
const mockUseReceiptCustomerLookup = useReceiptCustomerLookup as jest.Mock;
const mockUseReceiptForms = useReceiptForms as jest.Mock;
const mockUseReceiptActions = useReceiptActions as jest.Mock;
const mockUseReceiptGenerator = useReceiptGenerator as jest.Mock;
let mockSetViewingImage: jest.Mock;
let mockHandleReverseTransfer: jest.Mock;

describe('ReceiptManager', () => {
  beforeEach(() => {
    delete (globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps;
    delete (globalThis as { __receiptEditDialogProps?: ReceiptEditDialogProps }).__receiptEditDialogProps;
    mockApiCall.mockClear();
    mockUseLatestRequestGuard.mockReturnValue({ nextToken: jest.fn(() => 1), isLatest: jest.fn(() => true) });
    mockUseUiText.mockReturnValue((zh: string) => zh);
    mockUseStore.mockReturnValue({
      receipts: [],
      setReceipts: jest.fn(),
      loading: false,
      setLoading: jest.fn(),
      user: { role: 'ADMIN' },
    });
    mockUseLocale.mockReturnValue('zh');
    mockUseReceiptCustomerLookup.mockReturnValue({
      loadCustomerCandidates: jest.fn(),
    });
    mockSetViewingImage = jest.fn();
    mockHandleReverseTransfer = jest.fn();
    mockUseReceiptForms.mockReturnValue({
      showUpload: false,
      showDirectCreate: false,
      ocrResult: null,
      setOcrResult: jest.fn(),
      ocrCustomerMark: '',
      setOcrCustomerMark: jest.fn(),
      ocrCustomerName: '',
      setOcrCustomerName: jest.fn(),
      ocrCustomerId: '',
      setOcrCustomerId: jest.fn(),
      ocrCustomerCandidates: [],
      setOcrCustomerCandidates: jest.fn(),
      imagePreview: null,
      setImagePreview: jest.fn(),
      selectedFile: null,
      setSelectedFile: jest.fn(),
      savedImagePath: null,
      setSavedImagePath: jest.fn(),
      error: null,
      setError: jest.fn(),
      directForm: {
        receiptNo: '',
        date: '',
        tel: '',
        usd: '',
        invNo: '',
        orderNo: '',
        payer: '',
        customerMark: '',
        customerName: '',
        customerId: '',
        isDeposit: false,
      },
      setDirectForm: jest.fn(),
      directCustomerCandidates: [],
      directSavedImagePath: null,
      setDirectSavedImagePath: jest.fn(),
      directUploadedImageName: '',
      setDirectUploadedImageName: jest.fn(),
      pendingDirectImageSelection: null,
      setPendingDirectImageSelection: jest.fn(),
      directUploadStatus: 'idle',
      setDirectUploadStatus: jest.fn(),
      directUploadMessage: null,
      setDirectUploadMessage: jest.fn(),
      directUploadProgress: null,
      setDirectUploadProgress: jest.fn(),
      directInvConflict: false,
      directInvConflictCount: 0,
      ocrInvConflict: false,
      ocrInvConflictCount: 0,
      viewingImage: null,
      setViewingImage: mockSetViewingImage,
      handleShowUploadChange: jest.fn(),
      handleShowDirectCreateChange: jest.fn(),
      handleOcrCustomerMarkChange: jest.fn(),
      handleOcrCustomerSelect: jest.fn(),
      handleDirectCustomerMarkChange: jest.fn(),
      handleDirectCustomerSelect: jest.fn(),
      resetDirectForm: jest.fn(),
    });
    mockUseReceiptActions.mockReturnValue({
      uploading: false,
      directUploading: false,
      submitting: false,
      handleFileSelect: jest.fn(),
      handleConfirm: jest.fn(),
      handleDirectImageSelect: jest.fn(),
      handleConfirmDirectImageUpload: jest.fn(),
      handleMarkReceived: jest.fn(),
      handleDirectCreate: jest.fn(),
      handleDeleteReceipt: jest.fn(),
      handleReverseTransfer: mockHandleReverseTransfer,
      handleSubmitReceiptEdit: jest.fn(),
    });
    mockUseReceiptGenerator.mockReturnValue({
      showGeneratorLaunch: false,
      setShowGeneratorLaunch: jest.fn(),
      generatorOrderNo: '',
      setGeneratorOrderNo: jest.fn(),
      generatorUsdAmount: '',
      setGeneratorUsdAmount: jest.fn(),
      generatorPaymentMode: 'Espèces',
      setGeneratorPaymentMode: jest.fn(),
      generatorFraisStatus: 'Payé',
      setGeneratorFraisStatus: jest.fn(),
      generatorPaymentType: 'Standard',
      setGeneratorPaymentType: jest.fn(),
      generatorReceivedBy: 'Mamadou Dian Diallo',
      setGeneratorReceivedBy: jest.fn(),
      generatorContext: null,
      generatorContextLoading: false,
      generatorCreating: false,
      generatorError: null,
      resetGeneratorState: jest.fn(),
      createGeneratorSession: jest.fn(),
      resumeGeneratorSession: jest.fn(),
    });
  });

  it('orders top receipt actions for mobile-first flow with short labels and icons', async () => {
    await act(async () => {
      render(<ReceiptManager />);
    });

    const actionGroup = screen.getByTestId('receipt-manager-primary-actions');
    const actionButtons = screen.getAllByRole('button', {
      name: /上传收据|直接创建|生成签名收据/,
    });

    expect(actionGroup).toHaveClass('grid-flow-col');
    expect(actionButtons.map(button => button.querySelector('span')?.textContent)).toEqual(['创建', '生成', '上传']);
    for (const button of actionButtons) expect(button.querySelector('svg')).not.toBeNull();
  });

  it('keeps receipt status filters in a dropdown draft until query is clicked', async () => {
    await act(async () => {
      render(<ReceiptManager />);
    });

    mockApiCall.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /状态筛选/ }));

    expect(screen.getByLabelText('待签名')).toBeChecked();
    expect(screen.getByLabelText('已登记收款')).toBeChecked();
    expect(screen.getByLabelText('待水单')).toBeChecked();
    expect(screen.getByLabelText('银行转账中')).toBeChecked();
    expect(screen.getByLabelText('已签收')).not.toBeChecked();
    expect(screen.getByLabelText('已作废')).not.toBeChecked();

    fireEvent.click(screen.getByLabelText('已签收'));
    fireEvent.click(screen.getByLabelText('已作废'));
    expect(mockApiCall).not.toHaveBeenCalled();

    const queryButtons = screen.getAllByRole('button', { name: /查询/ });
    fireEvent.click(queryButtons[queryButtons.length - 1]);

    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith(expect.stringContaining('status=RECEIVED'));
      expect(mockApiCall).toHaveBeenCalledWith(expect.stringContaining('status=VOIDED'));
    });
  });

  it('keeps only search, mobile filters toggle, and search action in the mobile filter bar', async () => {
    await act(async () => {
      render(<ReceiptManager />);
    });

    const mobileBar = screen.getByTestId('receipt-mobile-filter-bar');
    expect(mobileBar).toHaveTextContent('筛选');
    expect(mobileBar).toHaveTextContent('查询');
    expect(mobileBar.querySelector('input[placeholder="搜索收据号/单号/付款人"]')).toBeInTheDocument();

    const mobileContent = screen.getByTestId('receipt-mobile-filter-content');
    expect(mobileContent).toHaveAttribute('data-expanded', 'false');

    fireEvent.click(screen.getByRole('button', { name: '筛选' }));

    expect(screen.getByTestId('receipt-mobile-filter-content')).toHaveAttribute('data-expanded', 'true');
  });

  it('uses and persists the account receipt page size preference', async () => {
    mockApiCall.mockImplementation(async (endpoint: string, options?: RequestInit) => {
      if (endpoint === 'settings?view=user-preferences') {
        return { success: true, data: { listPageSizes: { detail: 10, swift: 10, receipt: 20 } } };
      }
      if (endpoint === 'settings' && options?.method === 'POST') {
        return { success: true, data: { listPageSizes: { detail: 10, swift: 10, receipt: 50 } } };
      }
      return { success: true, data: [] };
    });
    mockUseStore.mockReturnValue({
      receipts: Array.from({ length: 41 }, (_, index) => ({
        id: `receipt-${index}`,
        receiptNo: `R-${index}`,
        date: '2026-05-04',
        tel: '123',
        usd: 100,
        invNo: 'INV-1',
        orderNo: `ORD-${index}`,
        payer: 'ACME',
        customerMark: 'MAB',
        status: 'SR_Received',
        imageUrl: null,
        isDeposit: false,
        isMerged: false,
        note: null,
        createdAt: '2026-05-04T00:00:00.000Z',
        creator: { id: 'admin-1', name: 'Admin', email: 'admin@example.com' },
      })),
      setReceipts: jest.fn(),
      loading: false,
      setLoading: jest.fn(),
      user: { role: 'ADMIN' },
    });

    await act(async () => {
      render(<ReceiptManager />);
    });

    await waitFor(() => {
      expect((globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps?.pageSize).toBe(20);
    });

    const receiptListProps = (globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps;
    await act(async () => {
      receiptListProps?.onNextPage();
    });

    expect((globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps?.currentPage).toBe(2);

    await act(async () => {
      fireEvent.change(screen.getByLabelText('每页条数'), { target: { value: '50' } });
      await Promise.resolve();
    });

    expect((globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps?.currentPage).toBe(1);
    expect((globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps?.pageSize).toBe(50);
    expect((globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps?.pageSizeOptions).toEqual([5, 10, 20, 50]);
    expect(mockApiCall).toHaveBeenCalledWith('settings', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        action: 'update-user-preferences',
        preferences: { listPageSizes: { receipt: 50 } },
      }),
    }));
  });

  it('wires receipt edit affordances for sales-visible receipts and normalizes existing ISO dates', async () => {
    mockUseStore.mockReturnValue({
      receipts: [
        {
          id: 'receipt-1',
          receiptNo: 'R-1',
          date: '2026-05-04T00:00:00.000Z',
          tel: '123',
          usd: 100,
          invNo: 'INV-1',
          orderNo: 'ORD-1',
          payer: 'ACME',
          customerMark: 'MAB',
          status: 'SR_Received',
          imageUrl: null,
          isDeposit: false,
          isMerged: false,
          note: null,
          createdAt: '2026-05-04T00:00:00.000Z',
          creator: { id: 'sales-1', name: 'Sales', email: 'sales@example.com' },
        },
      ],
      setReceipts: jest.fn(),
      loading: false,
      setLoading: jest.fn(),
      user: { role: 'SALES' },
    });

    await act(async () => {
      render(<ReceiptManager />);
    });

    const receiptListProps = (globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps;
    const editDialogProps = (globalThis as { __receiptEditDialogProps?: ReceiptEditDialogProps }).__receiptEditDialogProps;

    expect(receiptListProps).toBeDefined();
    expect(receiptListProps?.canEdit).toBe(true);
    expect(receiptListProps?.onReverseTransfer).toBe(mockHandleReverseTransfer);
    expect(typeof receiptListProps?.onEditReceipt).toBe('function');
    expect(editDialogProps).toBeDefined();
    expect(editDialogProps?.isAdmin).toBe(false);

    await act(async () => {
      receiptListProps?.onEditReceipt?.({
        id: 'receipt-1',
        receiptNo: 'R-1',
        date: '2026-05-04T00:00:00.000Z',
        tel: '123',
        usd: 100,
        invNo: 'INV-1',
        orderNo: 'ORD-1',
        payer: 'ACME',
        customerMark: 'MAB',
        status: 'SR_Received',
        imageUrl: null,
        isDeposit: false,
        isMerged: false,
        note: null,
        createdAt: '2026-05-04T00:00:00.000Z',
        creator: { id: 'sales-1', name: 'Sales', email: 'sales@example.com' },
      });
    });

    const openedEditDialogProps = (globalThis as { __receiptEditDialogProps?: ReceiptEditDialogProps }).__receiptEditDialogProps;
    expect(openedEditDialogProps?.form.date).toBe('2026-05-04');
    expect(openedEditDialogProps?.form.orderNo).toBe('ORD-1');
  });

  it('opens receipt image preview with bound receipt, invoice, and creator metadata', async () => {
    await act(async () => {
      render(<ReceiptManager />);
    });

    const receiptListProps = (globalThis as { __receiptListProps?: ReceiptListProps }).__receiptListProps;
    await act(async () => {
      receiptListProps?.onViewImage?.({
        id: 'receipt-990',
        receiptNo: '0000990',
        date: '2026-06-05T00:00:00.000Z',
        tel: '+224 664 51 79 52',
        usd: 4000,
        invNo: null,
        orderNo: 'AB-13B',
        payer: 'Thierno Oumar Barry "AB"',
        customerMark: 'AB',
        status: 'SR_Received',
        imageUrl: '/upload/images/receipts/ocr/ab.jpg',
        imageName: 'IMG_20260506_172643.jpg',
        isDeposit: false,
        isMerged: false,
        note: null,
        createdAt: '2026-05-06T23:21:12.074Z',
        creator: { id: 'sales-1', name: 'Pikin', email: 'grandtobusiness@gmail.com' },
        order: {
          id: 'order-unassociated',
          orderNo: 'AB-13B',
          amount: 0,
          orderBalance: 0,
          invoice: { invNo: 'Un_Associated' },
        },
      } as never);
    });

    expect(mockSetViewingImage).toHaveBeenCalledWith({
      url: '/api/receipt?action=preview-image&receiptId=receipt-990',
      originalUrl: '/api/upload-image?path=%2Fupload%2Fimages%2Freceipts%2Focr%2Fab.jpg',
      alt: '收据图片',
      orderNo: 'AB-13B',
      invNo: 'Un_Associated',
      creator: 'Pikin',
    });
  });
});
