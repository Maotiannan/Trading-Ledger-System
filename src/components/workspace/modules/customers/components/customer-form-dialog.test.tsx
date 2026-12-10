'use client';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CustomerFormDialog } from './customer-form-dialog';
import { apiCall, apiUploadCall } from '@/components/workspace/shared';

jest.mock('@/components/workspace/shared', () => ({
  apiCall: jest.fn(),
  apiUploadCall: jest.fn(),
  getApiErrorMessage: (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback,
  useLatestRequestGuard: jest.requireActual('@/components/workspace/hooks/use-latest-request-guard').useLatestRequestGuard,
}));

const saved = {
  id: 'asset-1',
  path: '/upload/images/customers/files/company.pdf',
  name: 'company.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 2048,
  createdAt: '2026-06-30T00:00:00.000Z',
};

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function baseProps(overrides: Partial<React.ComponentProps<typeof CustomerFormDialog>> = {}) {
  const tx = (zh: string, _en: string) => zh;
  return {
    open: true,
    editing: null,
    form: {
      mark: 'IB',
      orderName: 'IB',
      orderNames: [],
      name: 'Ibrahima',
      phone: '622443103',
      city: 'Conakry',
      consignee: '',
      companyName: 'OLD CO',
      credit: '',
      companyAddress: 'OLD ADDRESS',
      ownerId: 'sales-1',
    },
    isAdmin: true,
    ownerOptions: [],
    tx,
    phoneConflict: false,
    phoneConflictMessage: '',
    onOpenChange: jest.fn(),
    onFormChange: jest.fn(),
    onSubmit: jest.fn(),
    ...overrides,
  };
}

describe('CustomerFormDialog', () => {
  beforeEach(() => {
    jest.mocked(apiCall).mockReset().mockResolvedValue({ success: true, data: [] });
    jest.mocked(apiUploadCall).mockReset();
  });
  it('provides optional company contact maintenance in the existing administrator form', () => {
    const onFormChange = jest.fn();
    const props = baseProps({ onFormChange });
    const { rerender } = render(<CustomerFormDialog {...props} />);
    expect(screen.getByLabelText('公司联系方式')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('公司联系方式'), { target: { value: 'Company contact desk' } });
    const updater = onFormChange.mock.calls.at(-1)![0];
    expect(updater(props.form).companyContact).toBe('Company contact desk');
    rerender(<CustomerFormDialog {...props} isAdmin={false} />);
    expect(screen.queryByLabelText('公司联系方式')).not.toBeInTheDocument();
  });
  it('highlights phone input when a phone conflict exists', () => {
    render(
      <CustomerFormDialog
        {...baseProps({
          isAdmin: false,
          phoneConflict: true,
          phoneConflictMessage: '手机号冲突，请修改',
        })}
      />
    );

    const phoneInput = screen.getByPlaceholderText(/^PHONE\*$/);
    expect(phoneInput).toHaveClass('border-red-500');
    expect(phoneInput).toHaveAttribute('title', '手机号冲突，请修改');
    expect(screen.getByText('手机号冲突，请修改')).toBeInTheDocument();
  });

  it('renders english phone conflict copy when locale text is english', () => {
    const txEn = (_zh: string, en: string) => en;
    render(
      <CustomerFormDialog
        {...baseProps({
          tx: txEn,
          isAdmin: false,
          phoneConflict: true,
          phoneConflictMessage: 'Phone number conflict, please update it.',
        })}
      />
    );

    const phoneInput = screen.getByPlaceholderText(/^PHONE\*$/);
    expect(phoneInput).toHaveAttribute('title', 'Phone number conflict, please update it.');
    expect(screen.getByText('Phone number conflict, please update it.')).toBeInTheDocument();
  });

  it('shows progress and allows immediate deletion using the returned id with no list GET', async () => {
    const upload = deferred();
    jest.mocked(apiUploadCall).mockReturnValueOnce(upload.promise);
    render(<CustomerFormDialog {...baseProps({ editing: { id: 'customer-1' } })} />);
    const input = screen.getByLabelText('上传公司文件');
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { files: [new File(['synthetic'], 'company.pdf')] } });
    const [, body, callbacks] = jest.mocked(apiUploadCall).mock.calls[0];
    expect(body.get('action')).toBe('upload-company-file');
    expect(body.get('customerId')).toBe('customer-1');
    act(() => callbacks?.onUploadProgress?.({ loaded: 65, total: 100, percent: 65 }));
    expect(screen.getByRole('status')).toHaveTextContent('上传中 65%');
    act(() => callbacks?.onUploadStageChange?.('saving'));
    expect(screen.getByRole('status')).toHaveTextContent('保存中');
    await act(async () => upload.resolve({ success: true, data: { file: saved } }));
    expect(screen.getByText('company.pdf')).toBeInTheDocument();
    expect(apiCall).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '删除文件' }));
    await waitFor(() => expect(screen.queryByText('company.pdf')).not.toBeInTheDocument());
    expect(apiCall).toHaveBeenLastCalledWith('customer', {
      method: 'POST', body: JSON.stringify({ action: 'delete-company-file', assetId: saved.id }),
    });
    expect(apiCall).toHaveBeenCalledTimes(2);
  });

  it('ignores an old list after A to B to A while the new A mutation is saving', async () => {
    const staleList = deferred();
    const upload = deferred();
    jest.mocked(apiCall).mockReturnValueOnce(staleList.promise);
    jest.mocked(apiUploadCall).mockReturnValueOnce(upload.promise);
    const props = baseProps({ editing: { id: 'customer-1' } });
    const { rerender } = render(<CustomerFormDialog {...props} />);
    expect(screen.getByLabelText('上传公司文件')).toBeDisabled();
    rerender(<CustomerFormDialog {...props} editing={{ id: 'customer-2' }} />);
    rerender(<CustomerFormDialog {...props} />);
    const input = screen.getByLabelText('上传公司文件');
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { files: [new File(['synthetic'], 'company.pdf')] } });
    await act(async () => staleList.resolve({ success: true, data: [{ ...saved, name: 'stale.pdf' }] }));
    expect(input).toBeDisabled();
    expect(screen.queryByText('stale.pdf')).not.toBeInTheDocument();
    await act(async () => upload.resolve({ success: true, data: { file: saved } }));
    expect(screen.getByText('company.pdf')).toBeInTheDocument();
  });

  it.each(['upload', 'delete'])('ignores late %s callbacks after closing and reopening the same customer', async (operation) => {
    const pending = deferred();
    jest.mocked(apiCall).mockResolvedValueOnce({ success: true, data: [saved] });
    if (operation === 'upload') jest.mocked(apiUploadCall).mockReturnValueOnce(pending.promise);
    else jest.mocked(apiCall).mockReturnValueOnce(pending.promise);
    const props = baseProps({ editing: { id: 'customer-1' } });
    const { rerender } = render(<CustomerFormDialog {...props} />);
    await screen.findByText('company.pdf');
    if (operation === 'upload') {
      fireEvent.change(screen.getByLabelText('上传公司文件'), { target: { files: [new File(['synthetic'], 'company.pdf')] } });
    } else {
      fireEvent.click(screen.getByRole('button', { name: '删除文件' }));
    }
    rerender(<CustomerFormDialog {...props} open={false} />);
    rerender(<CustomerFormDialog {...props} />);
    await screen.findByText('当前没有公司文件');
    const callbacks = jest.mocked(apiUploadCall).mock.calls[0]?.[2];
    await act(async () => {
      callbacks?.onUploadStageChange?.('saving');
      callbacks?.onUploadProgress?.({ loaded: 65, total: 100, percent: 65 });
      pending.reject(new Error('stale error'));
    });
    expect(screen.queryByText('stale error')).not.toBeInTheDocument();
    expect(screen.getByLabelText('上传公司文件')).toBeEnabled();
    expect(screen.queryByText('company.pdf')).not.toBeInTheDocument();
  });
});
