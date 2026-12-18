'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useStore } from '@/lib/store';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  apiCall,
  getApiErrorMessage,
  getErrorMessage,
  peekPrefetchedApiResult,
  rememberPrefetchedApiResult,
  useLatestRequestGuard,
  useUiText,
} from '@/components/workspace/shared';
import { ImportResultDialog } from '@/components/workspace/components/import-result-dialog';
import { useImportResultTable } from '@/components/workspace/hooks';
import {
  CustomerFixDialog,
  CustomerFixQueue,
  CustomerConsigneeDialog,
  CustomerNotificationEmailDialog,
  CustomerFormDialog,
  CustomerList,
  CustomerLongTextPreviewDialog,
  CustomerOrderHistoryDialog,
  CustomerToolbar,
  type CustomerConsigneeItem,
  type CustomerOrderHistory,
} from './components';
import type { CustomerNotificationEmailItem, CustomerNotificationLanguage, CustomerOwnerOption } from './types';
import { useCustomerActions, useCustomerForms, useCustomerImportColumns } from './hooks';
import { useListPageSizePreference } from '@/components/workspace/modules/shared/use-list-page-size-preference';
import { parseNotificationEmail } from '@/lib/email/email-address';

function normalizePhoneToken(value: unknown): string {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function splitPhoneTokens(value: unknown): string[] {
  const raw = String(value || '').trim();
  if (!raw) return [];
  return Array.from(new Set(raw.split('/').map((part) => normalizePhoneToken(part)).filter(Boolean)));
}

function normalizeNotificationEmailRows(rawRows: unknown): CustomerNotificationEmailItem[] {
  if (!Array.isArray(rawRows)) return [];
  return rawRows.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Record<string, unknown>;
    const id = String(row.id || '').trim();
    const email = String(row.email || '').trim();
    if (!id || !email) return [];
    return [{
      id,
      email,
      isPrimary: Boolean(row.isPrimary),
      createdAt: typeof row.createdAt === 'string' ? row.createdAt : null,
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
    }];
  });
}

export function CustomerManager() {
  const tx = useUiText();
  const { user } = useStore();
  const isAdmin = user?.role === 'ADMIN';
  const canManageNotifications = user?.role === 'ADMIN' || user?.role === 'SALES';
  const defaultOwnerId = user?.id || '';
  const [customers, setCustomers] = useState<Array<Record<string, unknown>>>([]);
  const [ownerOptions, setOwnerOptions] = useState<CustomerOwnerOption[]>([]);
  const [importOwnerId, setImportOwnerId] = useState('');
  const [fixOrders, setFixOrders] = useState<Array<Record<string, unknown>>>([]);
  const [fixReceipts, setFixReceipts] = useState<Array<Record<string, unknown>>>([]);
  const [fixCustomerSearch, setFixCustomerSearch] = useState('');
  const [fixCustomerOptions, setFixCustomerOptions] = useState<Array<Record<string, unknown>>>([]);
  const [fixExistingCustomerId, setFixExistingCustomerId] = useState('');
  const [fixCustomerSearching, setFixCustomerSearching] = useState(false);
  const [search, setSearch] = useState('');
  const searchInput = useRef('');
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const requestedSearch = useRef<{ query: string; token: number } | null>(null);
  const [orderHistoryOpen, setOrderHistoryOpen] = useState(false);
  const [orderHistoryLoading, setOrderHistoryLoading] = useState(false);
  const [orderHistoryError, setOrderHistoryError] = useState('');
  const [orderHistoryTitle, setOrderHistoryTitle] = useState('');
  const [orderHistory, setOrderHistory] = useState<CustomerOrderHistory | null>(null);
  const [orderHistoryTarget, setOrderHistoryTarget] = useState<{ customerId: string; orderName: string } | null>(null);
  const [consigneeDialogCustomer, setConsigneeDialogCustomer] = useState<Record<string, unknown> | null>(null);
  const [consigneeRows, setConsigneeRows] = useState<CustomerConsigneeItem[]>([]);
  const [consigneeInput, setConsigneeInput] = useState('');
  const [consigneeLoading, setConsigneeLoading] = useState(false);
  const [consigneeSubmitting, setConsigneeSubmitting] = useState(false);
  const [consigneeError, setConsigneeError] = useState('');
  const [notificationDialogCustomer, setNotificationDialogCustomer] = useState<Record<string, unknown> | null>(null);
  const [notificationEmails, setNotificationEmails] = useState<CustomerNotificationEmailItem[]>([]);
  const [notificationLanguage, setNotificationLanguage] = useState<CustomerNotificationLanguage>('ENGLISH');
  const [notificationEmailInput, setNotificationEmailInput] = useState('');
  const [editingNotificationEmailId, setEditingNotificationEmailId] = useState<string | null>(null);
  const [notificationEmailLoading, setNotificationEmailLoading] = useState(false);
  const [notificationEmailSubmitting, setNotificationEmailSubmitting] = useState(false);
  const [notificationEmailError, setNotificationEmailError] = useState('');
  const customerRequestGuard = useLatestRequestGuard();
  const fixesRequestGuard = useLatestRequestGuard();
  const orderHistoryRequestGuard = useLatestRequestGuard();
  const notificationEmailRequestGuard = useLatestRequestGuard();
  const {
    pageSize: orderHistoryOrderPageSize,
    pageSizeOptions: orderHistoryOrderPageSizeOptions,
    savePageSize: saveOrderHistoryOrderPageSize,
  } = useListPageSizePreference('customerHistoryOrders');
  const {
    pageSize: orderHistoryReceiptPageSize,
    pageSizeOptions: orderHistoryReceiptPageSizeOptions,
    savePageSize: saveOrderHistoryReceiptPageSize,
  } = useListPageSizePreference('customerHistoryReceipts');
  const {
    customerImportInputRef,
    showCreate,
    setShowCreate,
    editing,
    setEditing,
    fixingTarget,
    setFixingTarget,
    customerImporting,
    setCustomerImporting,
    customerImportRows,
    setCustomerImportRows,
    showCustomerImportIssues,
    setShowCustomerImportIssues,
    customerIssueSubmitting,
    setCustomerIssueSubmitting,
    customerImportMessage,
    setCustomerImportMessage,
    customerLongTextPreview,
    setCustomerLongTextPreview,
    form,
    setForm,
    resetForm,
    openEdit,
    openFix,
    closeCustomerImportDialog,
    updateCustomerImportIssue,
  } = useCustomerForms({ defaultOwnerId });
  const customerImportTable = useImportResultTable(customerImportRows);
  const customerImportColumns = useCustomerImportColumns(updateCustomerImportIssue);

  const requestCustomers = useCallback(async (query: string, force = false) => {
    const previous = requestedSearch.current;
    if (!force && previous?.query === query && customerRequestGuard.isLatest(previous.token)) return true;
    const token = customerRequestGuard.nextToken();
    requestedSearch.current = { query, token };
    const endpoint = query ? `customer?search=${encodeURIComponent(query)}` : 'customer';
    const cached = query ? null : peekPrefetchedApiResult<{ success?: boolean; data?: Array<Record<string, unknown>> }>(endpoint);
    if (cached?.success && Array.isArray(cached.data) && customerRequestGuard.isLatest(token)) {
      setCustomers(cached.data);
    }
    try {
      const result = await apiCall(endpoint);
      if (!customerRequestGuard.isLatest(token)) return true;
      if (result.success) {
        setCustomers(Array.isArray(result.data) ? result.data : []);
        if (!query) rememberPrefetchedApiResult(endpoint, result);
        return true;
      }
    } catch {
      if (!customerRequestGuard.isLatest(token)) return true;
    }
    requestedSearch.current = null;
    return false;
  }, [customerRequestGuard]);

  const loadCustomers = useCallback(() => {
    clearTimeout(searchTimer.current);
    return requestCustomers(searchInput.current, true);
  }, [requestCustomers]);

  const updateSearch = (value: string, immediate = false) => {
    setSearch(value);
    const query = value.trim();
    const changed = query !== searchInput.current;
    if (changed) {
      searchInput.current = query;
      // Invalidate as soon as the input changes, not when the debounce expires.
      customerRequestGuard.nextToken();
    } else if (!immediate) {
      return;
    }
    clearTimeout(searchTimer.current);
    if (immediate) {
      void requestCustomers(query);
    } else {
      searchTimer.current = setTimeout(() => void requestCustomers(query), 275);
    }
  };

  const loadFixes = useCallback(async () => {
    const token = fixesRequestGuard.nextToken();
    const endpoint = 'customer/fixes';
    const cachedResult = peekPrefetchedApiResult<{ success?: boolean; data?: { orders?: Array<Record<string, unknown>>; receipts?: Array<Record<string, unknown>> } }>(endpoint);
    if (cachedResult?.success && cachedResult.data) {
      setFixOrders(Array.isArray(cachedResult.data.orders) ? cachedResult.data.orders : []);
      setFixReceipts(Array.isArray(cachedResult.data.receipts) ? cachedResult.data.receipts : []);
    }
    try {
      const result = await apiCall(endpoint);
      if (fixesRequestGuard.isLatest(token) && result.success && result.data) {
        setFixOrders(Array.isArray(result.data.orders) ? result.data.orders : []);
        setFixReceipts(Array.isArray(result.data.receipts) ? result.data.receipts : []);
        rememberPrefetchedApiResult(endpoint, result);
      }
    } catch {
      // This secondary refresh must not turn a successful customer write into a save error.
    }
  }, [fixesRequestGuard]);

  const {
    loadOwnerOptions,
    handleCreateOrUpdate,
    handleDelete,
    submitFix,
    downloadCustomerImportTemplate,
    handleCustomerExcelImport,
    retryCustomerIssueRows,
  } = useCustomerActions({
    tx,
    isAdmin,
    defaultOwnerId,
    importOwnerId,
    editing,
    fixingTarget,
    fixExistingCustomerId,
    form,
    latestFailedRows: customerImportTable.latestFailedRows,
    loadCustomers,
    loadFixes,
    setOwnerOptions,
    setImportOwnerId,
    setForm,
    setShowCreate,
    setEditing,
    setFixingTarget,
    setFixExistingCustomerId,
    setCustomerImporting,
    setCustomerImportRows,
    setShowCustomerImportIssues,
    setCustomerIssueSubmitting,
    setCustomerImportMessage,
    customerImportInputRef,
    resetForm,
    resetImportTable: customerImportTable.reset,
  });

  useEffect(() => {
    void loadCustomers();
    return () => {
      clearTimeout(searchTimer.current);
      customerRequestGuard.nextToken();
    };
  }, [customerRequestGuard, defaultOwnerId, loadCustomers]);

  useEffect(() => {
    void loadFixes();
    void loadOwnerOptions().catch(() => undefined);
  }, [loadFixes, loadOwnerOptions]);

  useEffect(() => {
    if (!fixingTarget) {
      return undefined;
    }
    const query = fixCustomerSearch.trim();
    if (!query) {
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setFixCustomerSearching(true);
      void apiCall(`customer?search=${encodeURIComponent(query)}`)
        .then((result) => {
          if (cancelled) return;
          setFixCustomerOptions(result.success && Array.isArray(result.data) ? result.data.filter((row: Record<string, unknown>) => row.canManage !== false).slice(0, 10) : []);
        })
        .catch(() => {
          if (!cancelled) setFixCustomerOptions([]);
        })
        .finally(() => {
          if (!cancelled) setFixCustomerSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [fixCustomerSearch, fixingTarget]);

  const canSeeExtended = isAdmin || customers.some((row) => row.companyName !== null || row.companyAddress !== null || row.credit !== null);
  const phoneConflictMessage = tx('手机号冲突，请修改', 'Phone number conflict, please update it.');
  const formatOwnerLabel = (row: Record<string, unknown>) => {
    const owner = (row.owner && typeof row.owner === 'object') ? (row.owner as Record<string, unknown>) : null;
    const ownerEmail = owner && typeof owner.email === 'string' ? owner.email : '';
    const ownerRole = owner && typeof owner.role === 'string' ? owner.role : '';
    if (ownerEmail) return `${ownerEmail}${ownerRole ? ` (${ownerRole})` : ''}`;
    return String(row.ownerId || '-');
  };
  const truncateLongText = (value: string, maxLength = 20) => {
    const normalized = value.trim();
    if (!normalized) return '-';
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, maxLength)}...`;
  };
  const activeOwnerId = isAdmin ? (form.ownerId || defaultOwnerId) : defaultOwnerId;
  const formPhoneConflict = (() => {
    const phoneTokens = splitPhoneTokens(form.phone);
    if (phoneTokens.length === 0) return false;
    const editingId = editing ? String(editing.id || '') : '';
    return customers.some((row) => {
      const rowOwnerId = String(row.ownerId || '');
      if (rowOwnerId !== activeOwnerId) return false;
      if (editingId && String(row.id || '') === editingId) return false;
      const rowTokens = splitPhoneTokens(row.phone);
      return rowTokens.some((token) => phoneTokens.includes(token));
    });
  })();
  const loadOrderNameHistory = useCallback(async (
    target: { customerId: string; orderName: string },
    pagination: {
      orderPage: number;
      orderPageSize: number;
      receiptPage: number;
      receiptPageSize: number;
    },
  ) => {
    const requestToken = orderHistoryRequestGuard.nextToken();
    const searchParams = new URLSearchParams({
      action: 'order-history',
      customerId: target.customerId,
      orderName: target.orderName,
      orderPage: String(pagination.orderPage),
      orderPageSize: String(pagination.orderPageSize),
      receiptPage: String(pagination.receiptPage),
      receiptPageSize: String(pagination.receiptPageSize),
    });

    setOrderHistoryLoading(true);
    setOrderHistoryError('');
    try {
      const result = await apiCall(`customer?${searchParams.toString()}`);
      if (!orderHistoryRequestGuard.isLatest(requestToken)) return;
      if (result.success && result.data) {
        setOrderHistory(result.data as CustomerOrderHistory);
      } else {
        setOrderHistoryError(String(result.message || result.error || tx('加载失败', 'Load failed')));
      }
    } catch (error) {
      if (orderHistoryRequestGuard.isLatest(requestToken)) {
        setOrderHistoryError(getApiErrorMessage(error, tx('加载失败', 'Load failed')));
      }
    } finally {
      if (orderHistoryRequestGuard.isLatest(requestToken)) {
        setOrderHistoryLoading(false);
      }
    }
  }, [orderHistoryRequestGuard, tx]);

  const openOrderNameHistory = (row: Record<string, unknown>, orderName: string) => {
    const customerId = String(row.id || '').trim();
    const trimmedOrderName = orderName.trim();
    if (!customerId || !trimmedOrderName) return;

    const target = { customerId, orderName: trimmedOrderName };
    setOrderHistoryTarget(target);
    setOrderHistoryOpen(true);
    setOrderHistoryError('');
    setOrderHistory(null);
    setOrderHistoryTitle(trimmedOrderName);
    void loadOrderNameHistory(target, {
      orderPage: 1,
      orderPageSize: orderHistoryOrderPageSize,
      receiptPage: 1,
      receiptPageSize: orderHistoryReceiptPageSize,
    });
  };

  const changeOrderHistoryPage = (orderPage: number) => {
    if (!orderHistoryTarget) return;
    void loadOrderNameHistory(orderHistoryTarget, {
      orderPage,
      orderPageSize: orderHistory?.orderPagination?.pageSize || orderHistoryOrderPageSize,
      receiptPage: orderHistory?.receiptPagination?.page || 1,
      receiptPageSize: orderHistory?.receiptPagination?.pageSize || orderHistoryReceiptPageSize,
    });
  };

  const changeReceiptHistoryPage = (receiptPage: number) => {
    if (!orderHistoryTarget) return;
    void loadOrderNameHistory(orderHistoryTarget, {
      orderPage: orderHistory?.orderPagination?.page || 1,
      orderPageSize: orderHistory?.orderPagination?.pageSize || orderHistoryOrderPageSize,
      receiptPage,
      receiptPageSize: orderHistory?.receiptPagination?.pageSize || orderHistoryReceiptPageSize,
    });
  };

  const changeOrderHistoryPageSize = (pageSize: number) => {
    if (!orderHistoryTarget) return;
    saveOrderHistoryOrderPageSize(pageSize);
    void loadOrderNameHistory(orderHistoryTarget, {
      orderPage: 1,
      orderPageSize: pageSize,
      receiptPage: orderHistory?.receiptPagination?.page || 1,
      receiptPageSize: orderHistory?.receiptPagination?.pageSize || orderHistoryReceiptPageSize,
    });
  };

  const changeReceiptHistoryPageSize = (pageSize: number) => {
    if (!orderHistoryTarget) return;
    saveOrderHistoryReceiptPageSize(pageSize);
    void loadOrderNameHistory(orderHistoryTarget, {
      orderPage: orderHistory?.orderPagination?.page || 1,
      orderPageSize: orderHistory?.orderPagination?.pageSize || orderHistoryOrderPageSize,
      receiptPage: 1,
      receiptPageSize: pageSize,
    });
  };

  const normalizeConsigneeRows = (rawRows: unknown): CustomerConsigneeItem[] => {
    if (!Array.isArray(rawRows)) return [];
    const rows: CustomerConsigneeItem[] = [];
    for (const item of rawRows) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const id = String(row.id || '').trim();
      const consignee = String(row.consignee || '').trim();
      if (!id || !consignee) continue;
      rows.push({
        id,
        consignee,
        isPrimary: Boolean(row.isPrimary),
        createdAt: typeof row.createdAt === 'string' ? row.createdAt : null,
        updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
      });
    }
    return rows;
  };

  const localConsigneeRows = (row: Record<string, unknown>): CustomerConsigneeItem[] => {
    const rows = normalizeConsigneeRows(row.consignees);
    if (rows.length > 0) return rows;
    const legacy = String(row.consignee || '').trim();
    return legacy ? [{ id: `legacy-${String(row.id || '')}`, consignee: legacy, isPrimary: true }] : [];
  };

  const loadConsignees = async (customerId: string) => {
    if (!customerId) return;
    setConsigneeLoading(true);
    setConsigneeError('');
    const result = await apiCall(`customer?action=consignees&customerId=${encodeURIComponent(customerId)}`);
    if (result.success) {
      setConsigneeRows(normalizeConsigneeRows(result.data));
    } else {
      setConsigneeError(String(result.message || result.error || tx('CONSIGNEE加载失败', 'Failed to load CONSIGNEE')));
    }
    setConsigneeLoading(false);
  };

  const openConsigneeManager = (row: Record<string, unknown>) => {
    const customerId = String(row.id || '').trim();
    setConsigneeDialogCustomer(row);
    setConsigneeRows(localConsigneeRows(row));
    setConsigneeInput('');
    setConsigneeError('');
    if (customerId) void loadConsignees(customerId);
  };

  const submitConsignee = async () => {
    const customerId = String(consigneeDialogCustomer?.id || '').trim();
    const consignee = consigneeInput.trim();
    if (!customerId || !consignee) return;
    setConsigneeSubmitting(true);
    setConsigneeError('');
    try {
      const result = await apiCall('customer', {
        method: 'POST',
        body: JSON.stringify({
          action: 'consignee-add',
          customerId,
          consignee,
        }),
      });
      if (result.success) {
        setConsigneeInput('');
        await loadConsignees(customerId);
        await loadCustomers();
      } else {
        setConsigneeError(String(result.message || result.error || tx('CONSIGNEE新增失败', 'Failed to add CONSIGNEE')));
      }
    } catch (error) {
      setConsigneeError(getErrorMessage(error, tx('CONSIGNEE新增失败', 'Failed to add CONSIGNEE')));
    } finally {
      setConsigneeSubmitting(false);
    }
  };

  const deleteConsignee = async (consigneeId: string) => {
    const customerId = String(consigneeDialogCustomer?.id || '').trim();
    if (!customerId || !consigneeId || consigneeId.startsWith('legacy-')) return;
    setConsigneeSubmitting(true);
    setConsigneeError('');
    try {
      const result = await apiCall('customer', {
        method: 'POST',
        body: JSON.stringify({
          action: 'consignee-delete',
          customerId,
          consigneeId,
        }),
      });
      if (result.success) {
        await loadConsignees(customerId);
        await loadCustomers();
      } else {
        setConsigneeError(String(result.message || result.error || tx('CONSIGNEE删除失败', 'Failed to delete CONSIGNEE')));
      }
    } catch (error) {
      setConsigneeError(getErrorMessage(error, tx('CONSIGNEE删除失败', 'Failed to delete CONSIGNEE')));
    } finally {
      setConsigneeSubmitting(false);
    }
  };

  const setPrimaryConsignee = async (consigneeId: string) => {
    const customerId = String(consigneeDialogCustomer?.id || '').trim();
    if (!customerId || !consigneeId || consigneeId.startsWith('legacy-')) return;
    setConsigneeSubmitting(true);
    setConsigneeError('');
    try {
      const result = await apiCall('customer', {
        method: 'POST',
        body: JSON.stringify({
          action: 'consignee-set-primary',
          customerId,
          consigneeId,
        }),
      });
      if (result.success) {
        await loadConsignees(customerId);
        await loadCustomers();
      } else {
        setConsigneeError(String(result.message || result.error || tx('默认CONSIGNEE更新失败', 'Failed to update default CONSIGNEE')));
      }
    } catch (error) {
      setConsigneeError(getErrorMessage(error, tx('默认CONSIGNEE更新失败', 'Failed to update default CONSIGNEE')));
    } finally {
      setConsigneeSubmitting(false);
    }
  };

  const loadNotificationProfile = useCallback(async (customerId: string) => {
    const id = customerId.trim();
    if (!id) return;
    const requestToken = notificationEmailRequestGuard.nextToken();
    setNotificationEmailLoading(true);
    setNotificationEmailError('');
    try {
      const result = await apiCall(`customer-notification-emails?customerId=${encodeURIComponent(id)}`);
      if (!notificationEmailRequestGuard.isLatest(requestToken)) return;
      if (!result.success) {
        setNotificationEmailError(String(result.message || result.error || tx('客户通知邮箱加载失败', 'Failed to load customer notification emails.')));
        return;
      }
      setNotificationEmails(normalizeNotificationEmailRows(result.data));
      setNotificationLanguage(String(result.language || 'ENGLISH').toUpperCase() === 'FRENCH' ? 'FRENCH' : 'ENGLISH');
    } catch (error) {
      if (notificationEmailRequestGuard.isLatest(requestToken)) {
        setNotificationEmailError(getApiErrorMessage(error, tx('客户通知邮箱加载失败', 'Failed to load customer notification emails.')));
      }
    } finally {
      if (notificationEmailRequestGuard.isLatest(requestToken)) {
        setNotificationEmailLoading(false);
      }
    }
  }, [notificationEmailRequestGuard, tx]);

  const openNotificationEmailManager = (row: Record<string, unknown>) => {
    if (!canManageNotifications) return;
    const customerId = String(row.id || '').trim();
    if (!customerId) return;
    setNotificationDialogCustomer(row);
    setNotificationEmails(normalizeNotificationEmailRows(row.notificationEmails));
    setNotificationLanguage(String(row.notificationLanguage || 'ENGLISH').toUpperCase() === 'FRENCH' ? 'FRENCH' : 'ENGLISH');
    setNotificationEmailInput('');
    setEditingNotificationEmailId(null);
    setNotificationEmailError('');
    void loadNotificationProfile(customerId);
  };

  const mutateNotificationProfile = async (body: Record<string, unknown>, resetInput = false) => {
    const customerId = String(notificationDialogCustomer?.id || '').trim();
    if (!customerId || notificationEmailSubmitting) return;
    setNotificationEmailSubmitting(true);
    setNotificationEmailError('');
    try {
      const { action, ...fields } = body;
      const result = await apiCall('customer-notification-emails', {
        method: 'POST',
        body: JSON.stringify({ action, customerId, ...fields }),
      });
      if (!result.success) {
        setNotificationEmailError(String(result.message || result.error || tx('客户通知设置保存失败', 'Failed to save customer notification settings.')));
        return;
      }
      if (resetInput) {
        setNotificationEmailInput('');
        setEditingNotificationEmailId(null);
      }
      await Promise.all([
        loadNotificationProfile(customerId),
        loadCustomers(),
      ]);
    } catch (error) {
      setNotificationEmailError(getApiErrorMessage(error, tx('客户通知设置保存失败', 'Failed to save customer notification settings.')));
    } finally {
      setNotificationEmailSubmitting(false);
    }
  };

  const submitNotificationEmail = async () => {
    let email: string;
    try {
      email = parseNotificationEmail(notificationEmailInput).email;
    } catch {
      setNotificationEmailError(tx('邮箱格式不正确', 'Invalid email format.'));
      return;
    }
    if (editingNotificationEmailId) {
      await mutateNotificationProfile({
        action: 'update',
        emailId: editingNotificationEmailId,
        email,
      }, true);
      return;
    }
    await mutateNotificationProfile({ action: 'add', email }, true);
  };

  const consigneeDialogCustomerLabel = (() => {
    if (!consigneeDialogCustomer) return '';
    const mark = String(consigneeDialogCustomer.mark || '').trim();
    const name = String(consigneeDialogCustomer.companyName || consigneeDialogCustomer.name || '').trim();
    return [mark, name].filter(Boolean).join(' / ');
  })();

  const notificationDialogCustomerLabel = (() => {
    if (!notificationDialogCustomer) return '';
    const mark = String(notificationDialogCustomer.mark || '').trim();
    const name = String(notificationDialogCustomer.companyName || notificationDialogCustomer.name || '').trim();
    return [mark, name].filter(Boolean).join(' / ');
  })();

  return (
    <div className="space-y-6">
      <CustomerToolbar
        isAdmin={isAdmin}
        search={search}
        importOwnerId={importOwnerId}
        ownerOptions={ownerOptions}
        customerImporting={customerImporting}
        tx={tx}
        inputRef={customerImportInputRef}
        onFileChange={(file) => void handleCustomerExcelImport(file)}
        onSearchChange={updateSearch}
        onSearchSubmit={(value) => updateSearch(value, true)}
        onImportOwnerChange={setImportOwnerId}
        onDownloadTemplate={downloadCustomerImportTemplate}
        onOpenImport={() => customerImportInputRef.current?.click()}
        onOpenCreate={() => {
          setEditing(null);
          resetForm();
          setShowCreate(true);
        }}
      />

      <Tabs defaultValue="customers">
        <TabsList>
          <TabsTrigger value="customers">{tx('客户列表', 'Customer List')}</TabsTrigger>
          <TabsTrigger value="fixes">{tx('待修复客户信息', 'Customer Fix Queue')}</TabsTrigger>
        </TabsList>

        <TabsContent value="customers">
          <CustomerList
            customers={customers}
            canSeeExtended={canSeeExtended}
            isAdmin={isAdmin}
            canManageNotifications={canManageNotifications}
            tx={tx}
            phoneConflictMessage={phoneConflictMessage}
            formatOwnerLabel={formatOwnerLabel}
            truncateLongText={truncateLongText}
            onPreviewLongText={(label, value) => setCustomerLongTextPreview({ label, value })}
            onOpenOrderNameHistory={(row, orderName) => { void openOrderNameHistory(row, orderName); }}
            onOpenConsignees={openConsigneeManager}
            onOpenNotificationEmails={openNotificationEmailManager}
            onEdit={openEdit}
            onDelete={handleDelete}
          />
        </TabsContent>

        <TabsContent value="fixes">
          <CustomerFixQueue
            fixOrders={fixOrders}
            fixReceipts={fixReceipts}
            tx={tx}
            onOpenFix={openFix}
          />
        </TabsContent>
      </Tabs>

      <CustomerFormDialog
        open={showCreate}
        editing={editing}
        form={form}
        isAdmin={isAdmin}
        ownerOptions={ownerOptions}
        tx={tx}
        phoneConflict={formPhoneConflict}
        accountId={user?.id}
        phoneConflictMessage={phoneConflictMessage}
        onOpenChange={setShowCreate}
        onFormChange={(updater) => setForm(updater)}
        onSubmit={handleCreateOrUpdate}
      />

      <CustomerFixDialog
        fixingTarget={fixingTarget}
        form={form}
        isAdmin={isAdmin}
        ownerOptions={ownerOptions}
        existingCustomerSearch={fixCustomerSearch}
        existingCustomerOptions={fixCustomerSearch.trim() ? fixCustomerOptions : []}
        existingCustomerId={fixExistingCustomerId}
        existingCustomerSearching={Boolean(fixCustomerSearch.trim()) && fixCustomerSearching}
        tx={tx}
        onOpenChange={(open) => {
          if (!open) {
            setFixingTarget(null);
            setFixExistingCustomerId('');
            setFixCustomerSearch('');
            setFixCustomerOptions([]);
            setFixCustomerSearching(false);
          }
        }}
        onFormChange={(updater) => setForm(updater)}
        onExistingCustomerSearchChange={setFixCustomerSearch}
        onExistingCustomerSearchSubmit={(value) => {
          const query = value.trim();
          setFixCustomerSearch(value);
          if (!query) return;
          setFixCustomerSearching(true);
          void apiCall(`customer?search=${encodeURIComponent(query)}`)
            .then((result) => {
              setFixCustomerOptions(result.success && Array.isArray(result.data) ? result.data.filter((row: Record<string, unknown>) => row.canManage !== false).slice(0, 10) : []);
            })
            .catch(() => setFixCustomerOptions([]))
            .finally(() => setFixCustomerSearching(false));
        }}
        onExistingCustomerSelect={(row) => {
          setFixExistingCustomerId(String(row.id || ''));
          setForm((prev) => ({
            ...prev,
            mark: String(row.mark || prev.mark || ''),
            orderName: String(row.orderName || prev.orderName || '').toUpperCase(),
            name: String(row.name || prev.name || ''),
            phone: String(row.phone || prev.phone || ''),
            city: String(row.city || prev.city || ''),
            companyName: String(row.companyName || prev.companyName || ''),
            companyAddress: String(row.companyAddress || prev.companyAddress || ''),
            credit: row.credit === null || row.credit === undefined ? prev.credit : String(row.credit),
            ownerId: String(row.ownerId || prev.ownerId || ''),
          }));
        }}
        onSubmit={submitFix}
      />

      <ImportResultDialog
        open={showCustomerImportIssues}
        onOpenChange={(open) => { if (!open) closeCustomerImportDialog(); else setShowCustomerImportIssues(true); }}
        title={tx('客户导入问题行处理', 'Customer Import Issue Rows')}
        description={customerImportMessage || tx('请查看导入结果，失败行可编辑后重试。', 'Check import results. Failed rows can be edited and retried.')}
        filter={customerImportTable.filter}
        onFilterChange={customerImportTable.setFilter}
        rows={customerImportTable.pagedRows}
        columns={customerImportColumns}
        attemptCount={customerImportTable.attemptCount}
        page={customerImportTable.page}
        totalPages={customerImportTable.totalPages}
        onPageChange={customerImportTable.setPage}
        onClose={closeCustomerImportDialog}
        onRetry={retryCustomerIssueRows}
        retrying={customerIssueSubmitting}
        retryDisabled={customerImportTable.latestFailedRows.length === 0}
      />

      <CustomerLongTextPreviewDialog
        preview={customerLongTextPreview}
        onOpenChange={(open) => { if (!open) setCustomerLongTextPreview(null); }}
      />

      <CustomerOrderHistoryDialog
        open={orderHistoryOpen}
        loading={orderHistoryLoading}
        error={orderHistoryError}
        title={orderHistoryTitle}
        history={orderHistory}
        tx={tx}
        orderPageSizeOptions={orderHistoryOrderPageSizeOptions}
        receiptPageSizeOptions={orderHistoryReceiptPageSizeOptions}
        onOrderPreviousPage={() => changeOrderHistoryPage(Math.max(1, (orderHistory?.orderPagination?.page || 1) - 1))}
        onOrderNextPage={() => changeOrderHistoryPage((orderHistory?.orderPagination?.page || 1) + 1)}
        onOrderPageSizeChange={changeOrderHistoryPageSize}
        onReceiptPreviousPage={() => changeReceiptHistoryPage(Math.max(1, (orderHistory?.receiptPagination?.page || 1) - 1))}
        onReceiptNextPage={() => changeReceiptHistoryPage((orderHistory?.receiptPagination?.page || 1) + 1)}
        onReceiptPageSizeChange={changeReceiptHistoryPageSize}
        onOpenChange={(open) => {
          setOrderHistoryOpen(open);
          if (!open) {
            orderHistoryRequestGuard.nextToken();
            setOrderHistory(null);
            setOrderHistoryError('');
            setOrderHistoryTarget(null);
          }
        }}
      />

      <CustomerConsigneeDialog
        open={Boolean(consigneeDialogCustomer)}
        customerLabel={consigneeDialogCustomerLabel}
        consignees={consigneeRows}
        inputValue={consigneeInput}
        loading={consigneeLoading}
        submitting={consigneeSubmitting}
        error={consigneeError}
        tx={tx}
        onOpenChange={(open) => {
          if (!open) {
            setConsigneeDialogCustomer(null);
            setConsigneeRows([]);
            setConsigneeInput('');
            setConsigneeError('');
          }
        }}
        onInputChange={setConsigneeInput}
        onAdd={() => { void submitConsignee(); }}
        onDelete={(id) => { void deleteConsignee(id); }}
        onSetPrimary={(id) => { void setPrimaryConsignee(id); }}
      />

      <CustomerNotificationEmailDialog
        open={Boolean(notificationDialogCustomer)}
        customerLabel={notificationDialogCustomerLabel}
        emails={notificationEmails}
        language={notificationLanguage}
        inputValue={notificationEmailInput}
        editingEmailId={editingNotificationEmailId}
        loading={notificationEmailLoading}
        submitting={notificationEmailSubmitting}
        error={notificationEmailError}
        tx={tx}
        onOpenChange={(open) => {
          if (!open) {
            notificationEmailRequestGuard.nextToken();
            setNotificationDialogCustomer(null);
            setNotificationEmails([]);
            setNotificationLanguage('ENGLISH');
            setNotificationEmailInput('');
            setEditingNotificationEmailId(null);
            setNotificationEmailError('');
          }
        }}
        onInputChange={setNotificationEmailInput}
        onSubmit={() => { void submitNotificationEmail(); }}
        onStartEdit={(item) => {
          setEditingNotificationEmailId(item.id);
          setNotificationEmailInput(item.email);
          setNotificationEmailError('');
        }}
        onCancelEdit={() => {
          setEditingNotificationEmailId(null);
          setNotificationEmailInput('');
          setNotificationEmailError('');
        }}
        onDelete={(emailId) => { void mutateNotificationProfile({ action: 'delete', emailId }, true); }}
        onSetPrimary={(emailId) => { void mutateNotificationProfile({ action: 'set-primary', emailId }); }}
        onLanguageChange={(language) => { void mutateNotificationProfile({ action: 'update-language', language }); }}
      />
    </div>
  );
}
