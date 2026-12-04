'use client';

import { useRequestText } from '@/components/workspace/hooks/use-request-text';
import { useCallback, useState, useRef } from 'react';
import { apiCall, getErrorMessage, toDateInputValue } from '@/components/workspace/shared';
import type { User } from '@/lib/store';
import { invalidateReceiptNoSuggestion } from '@/components/workspace/modules/receipts/receipt-no-suggestion-cache';
import { RECEIPT_GENERATOR_RECEIVED_BY } from '@/lib/receipt-generator-layout';
import type {
  BranchAdminOption,
  RematchPreviewGroup,
  RematchSelection,
  RematchTargetInvoice,
  SystemPoolRepairPreview,
  TransferFromOrder,
  TransferSourceReceipt,
} from '../types';

export type InvoiceToolText = (zh: string, en: string) => string;
type AuthUserOptionRow = Partial<BranchAdminOption> & { role?: string };
type TransferIntent = { payload: string; requestId: string };

function collectDescendantAdminOptions(rows: Array<BranchAdminOption>, currentUserId: string): BranchAdminOption[] {
  const childrenByParent = new Map<string, BranchAdminOption[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    if (!childrenByParent.has(row.parentId)) childrenByParent.set(row.parentId, []);
    childrenByParent.get(row.parentId)!.push(row);
  }

  const descendantIds = new Set<string>();
  const stack = [...(childrenByParent.get(currentUserId) || [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (descendantIds.has(current.id)) continue;
    descendantIds.add(current.id);
    const children = childrenByParent.get(current.id) || [];
    stack.push(...children);
  }

  return rows.filter((row) => row.id !== currentUserId && descendantIds.has(row.id));
}

export function useInvoiceTools(tx: InvoiceToolText, loadInvoices: () => Promise<void>, currentUser: User | null) {
  const [showTransferDialog, setShowTransferDialog] = useState(false);
  const [transferFromOrder, setTransferFromOrder] = useState<TransferFromOrder | null>(null);
  const [transferToOrderNo, setTransferToOrderNo] = useState('');
  const [transferAmount, setTransferAmount] = useState('');
  const [transferError, setTransferError] = useState('');
  const [transferSubmitting, setTransferSubmitting] = useState(false);
  const [transferSourceId, setTransferSourceId] = useState('');
  const [transferSources, setTransferSources] = useState<TransferSourceReceipt[]>([]);
  const [transferSourcesLoading, setTransferSourcesLoading] = useState(false);
  const [transferAvailable, setTransferAvailable] = useState('0.00');
  const [transferReceiver, setTransferReceiver] = useState<string>(RECEIPT_GENERATOR_RECEIVED_BY);
  const transferIntent = useRef<TransferIntent | null>(null);
  const transferGeneration = useRef(0);
  const transferStorageKey = (orderId: string) => `muledger-transfer-intent:v1:${currentUser?.id || '-'}:${orderId}`;

  const [showRematchDialog, setShowRematchDialog] = useState(false);
  const [rematchLoading, setRematchLoading] = useState(false);
  const [applyingRematch, setApplyingRematch] = useState(false);
  const [rematchGroups, setRematchGroups] = useState<RematchPreviewGroup[]>([]);
  const [rematchSelections, setRematchSelections] = useState<Record<string, RematchSelection>>({});
  const [poolRepairs, setPoolRepairs] = useState<SystemPoolRepairPreview[]>([]);
  const [rematchTargetInvoices, setRematchTargetInvoices] = useState<RematchTargetInvoice[]>([]);
  const [poolSelections, setPoolSelections] = useState<Record<string, string>>({});

  const [historyOrder, setHistoryOrder] = useState<{ id: string; title: string } | null>(null);

  const [editingInvoiceDateId, setEditingInvoiceDateId] = useState<string | null>(null);
  const [editingInvoiceShipDate, setEditingInvoiceShipDate] = useState('');
  const [editingInvoiceReleaseDate, setEditingInvoiceReleaseDate] = useState('');
  const [invoiceDateSaving, setInvoiceDateSaving] = useState(false);
  const [branchAdminOptions, setBranchAdminOptions] = useState<BranchAdminOption[]>([]);
  const [branchAdminLoading, setBranchAdminLoading] = useState(false);
  const [assigningInvoiceId, setAssigningInvoiceId] = useState<string | null>(null);
  const [invoiceBranchAdminSelections, setInvoiceBranchAdminSelections] = useState<Record<string, string>>({});

  const requestText = useRequestText(tx);
  const loadBranchAdminOptions = useCallback(async () => {
    if (currentUser?.role !== 'ADMIN') {
      setBranchAdminOptions([]);
      return;
    }
    setBranchAdminLoading(true);
    try {
      const result = await apiCall('auth', {
        method: 'POST',
        body: JSON.stringify({ action: 'list' }),
      });
      if (!result.success) {
        throw new Error(getErrorMessage(result, requestText('加载分支管理员失败', 'Failed to load branch admin options')));
      }
      const rows = (Array.isArray(result.data) ? result.data : []) as AuthUserOptionRow[];
      const adminRows = rows
        .filter((row): row is BranchAdminOption & { role: string } => Boolean(row?.id) && row?.role === 'ADMIN')
        .map((row) => ({
          id: String(row.id),
          email: String(row.email || ''),
          name: typeof row.name === 'string' || row.name === null ? row.name : null,
          level: typeof row.level === 'number' ? row.level : undefined,
          parentId: typeof row.parentId === 'string' || row.parentId === null ? row.parentId : null,
        }));
      setBranchAdminOptions(collectDescendantAdminOptions(adminRows, currentUser.id));
    } catch (error) {
      console.error(error);
      setBranchAdminOptions([]);
    } finally {
      setBranchAdminLoading(false);
    }
  }, [currentUser?.id, currentUser?.role, requestText]);

  const selectInvoiceBranchAdmin = (invoiceId: string, targetAdminId: string) => {
    setInvoiceBranchAdminSelections((prev) => ({
      ...prev,
      [invoiceId]: targetAdminId,
    }));
  };

  const assignInvoiceBranchAdmin = async (invoiceId: string) => {
    const targetAdminId = invoiceBranchAdminSelections[invoiceId];
    if (!targetAdminId) {
      alert(tx('请先选择分支管理员', 'Please select a branch admin first.'));
      return;
    }

    setAssigningInvoiceId(invoiceId);
    try {
      const result = await apiCall('invoice', {
        method: 'PUT',
        body: JSON.stringify({
          action: 'assignBranchAdmin',
          invoiceId,
          targetAdminId,
        }),
      });
      if (!result.success) {
        alert(getErrorMessage(result, tx('分配失败', 'Assignment failed')));
        return;
      }
      alert(result.message || tx('账单归属已分配', 'Invoice ownership assigned.'));
      await loadInvoices();
    } catch (error) {
      alert(getErrorMessage(error, tx('网络错误，请重试', 'Network error, please retry.')));
    } finally {
      setAssigningInvoiceId(null);
    }
  };

  const handleTransferDialogOpenChange = (open: boolean) => {
    setShowTransferDialog(open);
    if (!open) {
      transferGeneration.current += 1;
      setTransferFromOrder(null);
      setTransferToOrderNo('');
      setTransferAmount('');
      setTransferError('');
      setTransferSources([]);
      setTransferSourceId('');
      setTransferReceiver(RECEIPT_GENERATOR_RECEIVED_BY);
    }
  };

  const openTransferDialog = async (order: TransferFromOrder) => {
    const generation = ++transferGeneration.current;
    setTransferSourceId('');
    setTransferSources([]);
    setTransferAvailable('0.00');
    transferIntent.current = null;
    setTransferFromOrder(order);
    setShowTransferDialog(true);
    setTransferSourcesLoading(true);
    let previousSource = '';
    try {
      const stored = window.sessionStorage.getItem(transferStorageKey(order.id));
      if (stored) {
        const intent = JSON.parse(stored) as TransferIntent;
        const [from, to, amount, sourceId, receiver] = JSON.parse(intent.payload);
        if (from === order.id && typeof intent.requestId === 'string') {
          transferIntent.current = intent;
          previousSource = String(sourceId || '');
          setTransferSourceId(previousSource);
          setTransferToOrderNo(String(to || ''));
          setTransferAmount(String(amount || ''));
          setTransferReceiver(typeof receiver === 'string' && receiver ? receiver : RECEIPT_GENERATOR_RECEIVED_BY);
        }
      }
    } catch { /* Storage can be unavailable in private browsers. */ }
    try {
      const result = await apiCall(`invoice?action=transfer-balance-sources&orderId=${encodeURIComponent(order.id)}`);
      if (generation !== transferGeneration.current) return;
      const data = result.data as { receipts: TransferSourceReceipt[]; available: string };
      setTransferSources(data.receipts);
      setTransferAvailable(data.available);
      if (!previousSource && data.receipts.length === 1) {
        setTransferSourceId(data.receipts[0].id);
        setTransferAmount(data.receipts[0].available);
      }
    } catch (error) {
      if (generation === transferGeneration.current) setTransferError(getErrorMessage(error, requestText('加载可转收据失败', 'Could not load transferable receipts')));
    } finally {
      if (generation === transferGeneration.current) setTransferSourcesLoading(false);
    }
  };

  const handleTransferBalance = async () => {
    if (transferSubmitting) return;
    if (!transferFromOrder || !transferSourceId || !transferToOrderNo || !transferAmount) {
      setTransferError(tx('请填写完整信息', 'Please complete all required fields.'));
      return;
    }

    const amount = parseFloat(transferAmount);
    if (isNaN(amount) || amount <= 0) {
      setTransferError(tx('请输入有效金额', 'Please enter a valid amount.'));
      return;
    }

    setTransferSubmitting(true);
    setTransferError('');

    try {
      const intentPayload = JSON.stringify([transferFromOrder.id, transferToOrderNo.trim(), amount, transferSourceId, transferReceiver]);
      if (transferIntent.current?.payload !== intentPayload) {
        transferIntent.current = { payload: intentPayload, requestId: crypto.randomUUID() };
      }
      try { window.sessionStorage.setItem(transferStorageKey(transferFromOrder.id), JSON.stringify(transferIntent.current)); } catch { /* Keep the in-memory key. */ }
      const result = await apiCall('invoice', {
        method: 'PUT',
        body: JSON.stringify({
          action: 'transferBalance',
          fromOrderId: transferFromOrder.id,
          toOrderNo: transferToOrderNo.trim(),
          transferAmount: amount,
          sourceReceiptId: transferSourceId,
          receivedBy: transferReceiver,
          requestId: transferIntent.current.requestId,
        }),
      });

      if (result.success) {
        if (currentUser?.id) invalidateReceiptNoSuggestion(currentUser.id);
        try { window.sessionStorage.removeItem(transferStorageKey(transferFromOrder.id)); } catch { /* No persistent key to clear. */ }
        handleTransferDialogOpenChange(false);
        if (typeof result.data?.signingPath === 'string' && result.data.signingPath.startsWith('/receipt-generator/')) {
          window.location.assign(result.data.signingPath);
          return;
        }
        alert(tx('原转移已归档或取消，请在恢复区或收据管理中核对', 'Original transfer is archived or cancelled. Check Recovery or Receipt Management.'));
        await loadInvoices();
      } else {
        setTransferError(getErrorMessage(result, tx('转移失败', 'Transfer failed')));
      }
    } catch (err) {
      setTransferError(getErrorMessage(err, tx('网络错误，请重试', 'Network error, please retry.')));
      console.error(err);
    } finally {
      setTransferSubmitting(false);
    }
  };

  const openInvoiceDateEditor = (invoiceId: string, currentShipDate?: string | null, currentReleaseDate?: string | null) => {
    setEditingInvoiceDateId(invoiceId);
    setEditingInvoiceShipDate(toDateInputValue(currentShipDate));
    setEditingInvoiceReleaseDate(toDateInputValue(currentReleaseDate));
  };

  const clearInvoiceDateInputs = () => {
    setEditingInvoiceShipDate('');
    setEditingInvoiceReleaseDate('');
  };

  const cancelInvoiceDateEditor = () => {
    setEditingInvoiceDateId(null);
    clearInvoiceDateInputs();
  };

  const saveInvoiceDates = async () => {
    if (!editingInvoiceDateId) return;
    setInvoiceDateSaving(true);
    try {
      const result = await apiCall('invoice', {
        method: 'PUT',
        body: JSON.stringify({
          action: 'updateInvoiceDates',
          invoiceId: editingInvoiceDateId,
          shipDate: editingInvoiceShipDate || '',
          releaseDate: editingInvoiceReleaseDate || '',
        }),
      });
      if (!result.success) {
        alert(getErrorMessage(result, tx('保存失败', 'Save failed')));
        return;
      }
      cancelInvoiceDateEditor();
      await loadInvoices();
    } catch (error) {
      alert(error instanceof Error ? error.message : tx('保存失败', 'Save failed'));
    } finally {
      setInvoiceDateSaving(false);
    }
  };

  const openOrderHistory = (id: string, title: string) => setHistoryOrder({ id, title });

  const updateRematchSelection = (groupId: string, value: Partial<RematchSelection>, group: RematchPreviewGroup) => {
    setRematchSelections((prev) => ({
      ...prev,
      [groupId]: {
        keepOrderId: prev[groupId]?.keepOrderId || group.orders[0]?.id || '',
        mode: prev[groupId]?.mode || 'merge',
        orderIds: prev[groupId]?.orderIds || group.orders.map((order) => order.id),
        ...value,
      },
    }));
  };

  const updatePoolSelection = (sourceOrderId: string, targetInvoiceId: string) => {
    setPoolSelections((previous) => ({
      ...previous,
      [sourceOrderId]: targetInvoiceId,
    }));
  };

  const openRematchDialog = async () => {
    setRematchLoading(true);
    try {
      const result = await apiCall('invoice', {
        method: 'PUT',
        body: JSON.stringify({ action: 'rematch-preview' }),
      });

      if (result.success) {
        const preview = result.data && typeof result.data === 'object'
          ? result.data as Record<string, unknown>
          : {};
        const groups = Array.isArray(preview.groups) ? preview.groups as RematchPreviewGroup[] : [];
        const nextPoolRepairs = Array.isArray(preview.poolRepairs)
          ? preview.poolRepairs as SystemPoolRepairPreview[]
          : [];
        const targetInvoices = Array.isArray(preview.targetInvoices)
          ? preview.targetInvoices as RematchTargetInvoice[]
          : [];
        setRematchGroups(groups);
        setPoolRepairs(nextPoolRepairs);
        setRematchTargetInvoices(targetInvoices);
        const defaultSelections: Record<string, RematchSelection> = {};
        for (const group of groups) {
          const first = group.orders?.[0];
          if (!first) continue;
          defaultSelections[group.groupId] = {
            keepOrderId: first.id,
            mode: 'merge',
            orderIds: group.orders.map((o: { id: string }) => o.id),
          };
        }
        setRematchSelections(defaultSelections);
        const defaultPoolSelections: Record<string, string> = {};
        for (const row of nextPoolRepairs) {
          if (row.repairMode === 'MANUAL' && row.targetInvoiceId) {
            defaultPoolSelections[row.sourceOrderId] = row.targetInvoiceId;
          }
        }
        setPoolSelections(defaultPoolSelections);
        setShowRematchDialog(true);
      } else {
        alert(getErrorMessage(result, tx('刷新失败', 'Rematch failed')));
      }
    } catch (err) {
      alert(getErrorMessage(err, tx('网络错误，请重试', 'Network error, please retry.')));
      console.error(err);
    } finally {
      setRematchLoading(false);
    }
  };

  const handleRematchApply = async () => {
    setApplyingRematch(true);
    try {
      const resolutions = Object.entries(rematchSelections).map(([groupId, selection]) => ({
        groupId,
        keepOrderId: selection.keepOrderId,
        mode: selection.mode,
        orderIds: selection.orderIds,
      }));
      const unresolvedManual = poolRepairs.some(
        (row) => row.repairMode === 'MANUAL' && !poolSelections[row.sourceOrderId],
      );
      if (unresolvedManual) {
        alert(tx('请为所有待修复订单选择目标账单', 'Select a target invoice for every manual repair.'));
        return;
      }
      const poolResolutions = poolRepairs
        .filter((row) => row.repairMode === 'MANUAL')
        .map((row) => ({
          sourceOrderId: row.sourceOrderId,
          targetInvoiceId: poolSelections[row.sourceOrderId],
        }));
      const result = await apiCall('invoice', {
        method: 'PUT',
        body: JSON.stringify({ action: 'rematch-apply', resolutions, poolResolutions }),
      });
      if (!result.success) {
        alert(getErrorMessage(result, tx('应用失败', 'Apply rematch failed')));
        return;
      }
      alert(result.message || tx('刷新成功', 'Rematch completed'));
      setShowRematchDialog(false);
      await loadInvoices();
    } catch (err) {
      alert(getErrorMessage(err, tx('网络错误，请重试', 'Network error, please retry.')));
    } finally {
      setApplyingRematch(false);
    }
  };

  return {
    showTransferDialog,
    transferFromOrder,
    transferToOrderNo,
    setTransferToOrderNo,
    transferAmount,
    setTransferAmount,
    transferError,
    transferSubmitting,
    transferSourceId, setTransferSourceId, transferSources, transferSourcesLoading, transferAvailable, transferReceiver, setTransferReceiver,
    handleTransferDialogOpenChange,
    openTransferDialog,
    handleTransferBalance,
    showRematchDialog,
    setShowRematchDialog,
    rematchLoading,
    applyingRematch,
    rematchGroups,
    rematchSelections,
    poolRepairs,
    rematchTargetInvoices,
    poolSelections,
    updateRematchSelection,
    updatePoolSelection,
    openRematchDialog,
    handleRematchApply,
    historyOrder,
    setHistoryOrder,
    openOrderHistory,
    editingInvoiceDateId,
    editingInvoiceShipDate,
    setEditingInvoiceShipDate,
    editingInvoiceReleaseDate,
    setEditingInvoiceReleaseDate,
    invoiceDateSaving,
    branchAdminOptions,
    branchAdminLoading,
    assigningInvoiceId,
    invoiceBranchAdminSelections,
    loadBranchAdminOptions,
    selectInvoiceBranchAdmin,
    assignInvoiceBranchAdmin,
    openInvoiceDateEditor,
    clearInvoiceDateInputs,
    cancelInvoiceDateEditor,
    saveInvoiceDates,
  };
}
