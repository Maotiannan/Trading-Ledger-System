import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DeletionManager } from './deletion-manager';
import { apiCall as relocationApi } from '@/components/workspace/api/client';
import { apiCall, useUiText } from '@/components/workspace/shared';
import { useStore } from '@/lib/store';

jest.mock('@/components/workspace/shared', () => ({
  apiCall: jest.fn(),
  getApiErrorMessage: (cause: { error?: string }, fallback: string) => cause?.error ?? fallback,
  useUiText: jest.fn(),
}));

jest.mock('@/components/workspace/api/client',()=>({...jest.requireActual('@/components/workspace/api/client'),apiCall:jest.fn(async()=>({data:[]}))}));
jest.mock('@/lib/store', () => ({
  useStore: jest.fn(),
}));

const mockApiCall = apiCall as jest.Mock;
const mockUseUiText = useUiText as jest.Mock;
const mockUseStore = useStore as unknown as jest.Mock;

const deletionRequests = Array.from({ length: 25 }, (_, index) => ({
  id: `del-${index + 1}`,
  targetType: 'RECEIPT' as const,
  targetId: `receipt-${index + 1}`,
  reason: `reason-${index + 1}`,
  status: index < 7 ? 'PENDING' as const : 'APPROVED' as const,
  requestedBy: 'sales-1',
  approvedBy: index < 7 ? null : 'admin-1',
  createdAt: '2026-05-07T00:00:00.000Z',
  requester: { id: 'sales-1', name: `Sales ${index + 1}`, email: 'sales@example.com' },
  approver: index < 7 ? null : { id: 'admin-1', name: 'Admin', email: 'admin@example.com' },
}));

function buildReceiptEditRequests(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `receipt-edit-${index + 1}`,
    status: index < 7 ? 'PENDING' : 'APPROVED',
    requestedByName: `Sales ${index + 1}`,
    approvedByName: null,
    requestedAt: '2026-05-07T00:00:00.000Z',
    beforeSnapshot: {
      receiptNo: `R-${index + 1}`,
      date: '2026-05-07',
      orderNo: `ORD-${index + 1}`,
      invNo: null,
      customerMark: 'MAB',
      payer: 'Payer',
      tel: '620000000',
    },
    afterSnapshot: {
      receiptNo: `R-${index + 1}`,
      date: '2026-05-07',
      orderNo: index === 0 ? 'ORD-UPDATED-1' : `ORD-${index + 1}`,
      invNo: null,
      customerMark: 'MAB',
      payer: 'Payer',
      tel: '620000000',
    },
  }));
}

function buildDetailEditRequests(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `detail-edit-${index + 1}`,
    status: index < 7 ? 'PENDING' : 'APPROVED',
    requestedByName: `Sales ${index + 1}`,
    approvedByName: null,
    requestedAt: '2026-05-07T00:00:00.000Z',
    beforeSnapshot: {
      date: '2026-05-07',
      items: [{ mark: 'MAB', orderNo: `ORD-${index + 1}`, amount: 100, receiptId: null }],
    },
    afterSnapshot: {
      date: '2026-05-07',
      items: [{ mark: 'MAB', orderNo: `ORD-${index + 1}`, amount: 100, receiptId: null }],
    },
  }));
}

function buildSwiftEditRequests(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `swift-edit-${index + 1}`,
    status: index < 7 ? 'PENDING' : 'APPROVED',
    requestedByName: `Sales ${index + 1}`,
    approvedByName: null,
    requestedAt: '2026-05-07T00:00:00.000Z',
    beforeSnapshot: {
      date: '2026-05-07',
      amount: 100,
      senderName: 'Sender',
      senderAddress: null,
      receiverName: 'Receiver',
      receiverAccount: '123',
    },
    afterSnapshot: {
      date: '2026-05-07',
      amount: 100,
      senderName: 'Sender',
      senderAddress: null,
      receiverName: 'Receiver',
      receiverAccount: '123',
    },
  }));
}

describe('DeletionManager approval pagination', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockApiCall.mockReset();
    mockUseUiText.mockReturnValue((zh: string) => zh);
    mockUseStore.mockReturnValue({
      deletionRequests,
      setDeletionRequests: jest.fn(),
      user: { role: 'ADMIN' },
    });
    mockApiCall.mockImplementation(async (endpoint: string, options?: { body?: string }) => {
      if (endpoint === 'receipt' && options?.body?.includes('list-edit-requests')) {
        return { success: true, data: buildReceiptEditRequests(25) };
      }
      if (endpoint === 'detail' && options?.body?.includes('list-edit-requests')) {
        return { success: true, data: buildDetailEditRequests(25) };
      }
      if (endpoint === 'swift' && options?.body?.includes('list-edit-requests')) {
        return { success: true, data: buildSwiftEditRequests(25) };
      }
      return { success: true, data: deletionRequests };
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('uses five independent sections, not the filtered or paginated count', async () => {
    render(<DeletionManager />);
    await act(async () => { jest.runOnlyPendingTimers(); });
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(5);
    const empty = screen.getByRole('button', { name: '订单转移审批 0' });
    expect(empty).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(empty);
    expect(screen.getByText('暂无待审批的订单转移')).toBeVisible();
    const pending = screen.getByRole('button', { name: '删除申请 7' });
    expect(pending).toHaveAttribute('aria-expanded', 'true');
    fireEvent.change(screen.getByLabelText('搜索 删除申请'), { target: { value: 'reason-2' } });
    fireEvent.click(screen.getByLabelText('查询 删除申请'));
    expect(screen.queryByText('reason-1')).toBeNull();
    fireEvent.click(pending);
    expect(screen.getByText('reason-2')).not.toBeVisible();
    fireEvent.click(pending);
    expect(screen.getByText('reason-2')).toBeVisible();
    expect(pending).toHaveTextContent('7');
  });

  it('allows confirmation of current amounts and explicitly confirms rejection with funds', async () => {
    const preview = { kind: 'PART', orderNo: 'ORDER-01', invoiceNo: 'INV-01', originalMark: 'OLD', targetMark: 'NEW',
      amount: '25.00', previousDue: '50.00', previousPaid:'0.00', paid: '10.00', due: '50.00', before: '50.00', after: '25.00',
      targetBefore: '0.00', targetAfter: '25.00', receipts: ['R-01'], returned: '0.00' };
    (relocationApi as jest.Mock).mockResolvedValueOnce({ success: true, data: [{
      requestId: 'move-01', preview, requester: 'Demo', createdAt: '2026-12-01', changed:true, financial:true, originalMark:'OLD',targetMark:'NEW',reviewRevision:'live',orderAmount:'50.00',currentPaid:'10.00',
      amount:'25.00',applied:'10.00',targetDue:'15.00',originalDue:'25.00',currentDue:'40.00',entries:[{no:'R-01',id:'r1',amount:'10.00',from:'B',defaultId:'B'}],
      targetId:'B',originalId:'A',canReview:true,canReject:true,returned:'10.00',returnCount:1,
    }] }).mockResolvedValueOnce({ success: true, data: { status: 'REJECTED' } }).mockResolvedValueOnce({success:true,data:[]});
    render(<DeletionManager />);
    await act(async () => { jest.runOnlyPendingTimers(); });
    const header = screen.getByRole('button', { name: '订单转移审批 1' });
    expect(header).toHaveAttribute('aria-expanded', 'true');
    const section = within(document.getElementById(header.getAttribute('aria-controls')!)!);
    expect(section.getByText(/OLD → NEW/)).toBeVisible();
    expect(section.getByText(/R-01 · .10.00 · NEW/)).toBeVisible();
    expect(section.getByText('$40.00')).toBeVisible();
    expect(section.getByRole('button',{name:'确认最新账务并批准'})).toBeEnabled();
    const confirmation=jest.spyOn(window,'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(section.getByRole('button',{name:'拒绝'}));
    expect(confirmation).toHaveBeenCalledWith(expect.stringContaining('NEW · 1 笔收款 · $10.00'));
    expect(confirmation).toHaveBeenCalledWith(expect.stringContaining('预付款池，不自动抵扣其他欠款'));
    expect(header).toHaveTextContent('1');
    await act(async () => { fireEvent.click(section.getByRole('button', { name: '拒绝' })); });
    confirmation.mockRestore();
    expect(header).toHaveTextContent('0');
    expect(header).toHaveAttribute('aria-expanded', 'false');
  });

  it.each(['0.60','0.00'])('only a verified inherited excess may exceed the transferred face amount (%s)', async inheritedSurplus => {
    const preview={kind:'ALL',orderNo:'ORDER-02',invoiceNo:'INV-02',originalMark:'OLD',targetMark:'NEW',orderAmount:'100.00',
      amount:'100.00',previousDue:'0.00',previousPaid:'100.60',paid:'100.60',due:'0.00',before:'0.00',after:'0.00',
      targetBefore:'0.00',targetAfter:'0.00',receipts:['R-02'],returned:'0.00'};
    (relocationApi as jest.Mock).mockResolvedValueOnce({success:true,data:[{
      requestId:'move-02',preview,requester:'Demo',createdAt:'2026-12-01',changed:true,financial:true,originalMark:'OLD',targetMark:'NEW',
      reviewRevision:'live',orderAmount:'100.00',currentPaid:'100.60',amount:'100.00',applied:'100.60',targetDue:'-0.60',originalDue:'0.00',
      currentDue:'0.00',entries:[],projected:{originalDue:'0.00',targetDue:'0.00',inheritedSurplus},
      targetId:'B',originalId:'A',canReview:true,canReject:true,returned:'0.00',returnCount:0,
    }]});
    render(<DeletionManager />);
    await act(async () => {jest.runOnlyPendingTimers();});
    expect(screen.getByText(/NEW · 本次已付.*100.60.*剩余欠款.*0.00/)).toBeVisible();
    const button=screen.getByRole('button',{name:'确认最新账务并批准'});
    if(inheritedSurplus==='0.60')expect(button).toBeEnabled();
    else expect(button).toBeDisabled();
  });

  it('shows the three values for a conflict and leaves rejection available', async () => {
    mockApiCall.mockImplementation(async (endpoint, options) => {
      if (options?.body?.includes('"review-edit"')) return { success: false, code: 'APPROVAL_BASELINE_CONFLICT',
        detail: { fields: [{ field: 'payer', known: true, before: 'Old', requested: 'Proposed', current: 'Current' }] } };
      return { success: true, data: endpoint === 'receipt' ? buildReceiptEditRequests(1) : [] };
    });
    render(<DeletionManager />);
    await act(async () => { jest.runOnlyPendingTimers(); });
    const row = screen.getByText(/ORD-1 → ORD-UPDATED-1/).closest('tr')!;
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '批准' })); });
    expect(screen.getByText('申请时: Old')).toBeVisible();
    expect(screen.getByText('申请修改为: Proposed')).toBeVisible();
    expect(screen.getByText('当前值: Current')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('拒绝此申请');
    expect(within(row).getByRole('button', { name: '拒绝' })).toBeEnabled();
  });

  it('offers only rejection for a locked request and reports an unsuccessful decision', async () => {
    mockApiCall.mockImplementation(async (endpoint, options) => {
      const action = options?.body ? JSON.parse(options.body).action : '';
      if (action === 'review-edit') return { success: false, error: 'Decision did not complete' };
      return { success: true, data: endpoint === 'detail' ? [{ ...buildDetailEditRequests(1)[0], approvalBlocked: true }] : [] };
    });
    render(<DeletionManager />);
    await act(async () => { jest.runOnlyPendingTimers(); });
    const row = screen.getByText('原单已锁定，仅可拒绝').closest('tr')!;
    expect(within(row).queryByRole('button', { name: '批准' })).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '拒绝' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('Decision did not complete');
    expect(mockApiCall).toHaveBeenCalledWith('detail', expect.objectContaining({
      body: JSON.stringify({ action: 'review-edit', requestId: 'detail-edit-1', decision: 'reject' }),
    }));
  });

  it('shows only pending approval rows by default at 5 rows per page', async () => {
    render(<DeletionManager />);

    expect(screen.getByText('reason-5')).toBeInTheDocument();
    expect(screen.queryByText('reason-6')).not.toBeInTheDocument();
    expect(screen.queryByText('reason-8')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('下一页 删除申请'));
    });

    expect(screen.getByText('reason-6')).toBeInTheDocument();
    expect(screen.queryByText('reason-5')).not.toBeInTheDocument();
  });

  it('shows all approval rows only after checking ALL and searching', async () => {
    render(<DeletionManager />);

    await act(async () => {
      jest.runOnlyPendingTimers();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText('reason-8')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('ALL 删除申请'));
      fireEvent.click(screen.getByLabelText('查询 删除申请'));
    });

    expect(screen.getByText('reason-1')).toBeInTheDocument();
    expect(screen.queryByText('reason-6')).not.toBeInTheDocument();
  });

  it('renders only changed requested values as before and after differences', async () => {
    render(<DeletionManager />);

    await act(async () => {
      jest.runOnlyPendingTimers();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByText(/ORDER NO/)).toBeInTheDocument();
    });
    expect(screen.getByText(/ORD-1 → ORD-UPDATED-1/)).toBeInTheDocument();
    expect(screen.queryByText(/Receipt No: R-1/)).not.toBeInTheDocument();
    expect(screen.getAllByLabelText(/下一页/).length).toBeGreaterThanOrEqual(4);
  });
});
