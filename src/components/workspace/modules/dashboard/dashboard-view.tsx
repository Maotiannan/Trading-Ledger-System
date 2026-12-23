'use client';

import React, { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import { useRequestText } from '@/components/workspace/hooks/use-request-text';
import { useStore } from '@/lib/store';
import Link from 'next/link';
import { getWorkspacePath } from '@/components/workspace/routes';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  normalizeDashboardLayoutPreference,
  type DashboardCardId,
  type DashboardLayoutPreference,
} from '@/lib/dashboard-layout-preference';
import { formatOrderNameDisplay, formatUsdAmount, formatUsdCents } from '@/lib/display-format';
import { formatAppDate } from '@/lib/app-time';
import {
  ReceiptImagePreviewDialog,
  type ReceiptImagePreviewInfo,
} from '@/components/workspace/modules/receipts/components/receipt-image-preview-dialog';
import {
  type CustomerOrderHistory,
  type CustomerOrderHistoryReceipt,
} from '@/components/workspace/modules/customers/components/customer-order-history-dialog';
import type { DashboardCustomerOutstanding } from '@/lib/dashboard-customer-outstanding';
import { useListPageSizePreference } from '@/components/workspace/modules/shared/use-list-page-size-preference';
import { loadClientUserPreferences, readClientUserPreferences } from '@/components/workspace/modules/shared/user-preferences-cache';
import { CustomerAnalyticsCard } from './components/customer-analytics-card';
import { BankTransferSwiftsCard } from './components/bank-transfer-swifts-card';
import { DashboardCardPagination } from './components/dashboard-card-pagination';
import { DashboardCustomerDetailDialog } from './components/dashboard-customer-detail-dialog';
import { ledgerDataRevision, revalidateLedgerData, subscribeLedgerData } from './ledger-data-revalidation';
import {
  readDashboardSummaryCache,
  rememberDashboardSummary,
} from './dashboard-summary-cache';
import {
  makeCustomerHistoryCacheKey,
  readCustomerHistoryCache,
  rememberCustomerHistory,
} from './customer-history-cache';
import {
  CustomerCandidate,
  IMPORT_RESULT_PAGE_SIZE,
  apiCall,
  fetchCustomerCandidatesByMark,
  fetchServerDate,
  getApiResponseErrorMessage,
  getErrorMessage,
  initCustomerImportRowViews,
  initInvoiceImportRowViews,
  mergeCustomerImportRowViews,
  mergeInvoiceImportRowViews,
  summarizeRowsForAlert,
  toCustomerImportRowResults,
  toCustomerImportRowResultsFromIssues,
  toDateInputValue,
  toInvoiceImportRowResults,
  toInvoiceImportRowResultsFromIssues,
  useLatestRequestGuard,
  useUiText,
  type CustomerImportIssueRow,
  type CustomerImportRowResult,
  type CustomerImportRowView,
  type InvoiceImportIssueRow,
  type InvoiceImportRowResult,
  type InvoiceImportRowView,
} from '@/components/workspace/shared';
import { getReceiptImageUrls } from '@/components/workspace/api/client';
import {
  Loader2, LogIn, LogOut, Users, FileText, Receipt, FileSpreadsheet,
  Building2, Trash2, Plus, Upload, Check, AlertTriangle, Eye,
  History, ArrowRight, RefreshCw, UserPlus, Key, LayoutDashboard, Settings, Save,
  ChevronDown, ChevronRight, Pencil
} from 'lucide-react';

type DashboardReleasedInvoice = {
  id: string;
  invNo: string;
  releaseDate: string;
  daysSinceRelease: number;
  outstanding: number;
  orders: Array<{
    orderId: string;
    pendingDue?:number;
    orderNo: string;
    amount: number;
    outstanding: number;
  }>;
};

type DashboardCustomerSearchItem = {
  customerId: string;
  mark: string;
  name: string;
  orderNames: string[];
};

type DashboardCustomerSearchResult = {
  query: string;
  items: DashboardCustomerSearchItem[];
};

type DashboardCustomerDetailTarget = {
  customerId: string | null;
  title: string;
  customerMark?: string;
  previewOutstanding: DashboardCustomerOutstanding | null;
};

type DashboardCustomerHistoryResponse = CustomerOrderHistory & {
  orderNames?: string[];
  outstanding?: DashboardCustomerOutstanding | null;
  sourceDatesStale?: boolean;
};

type HistoryPagination = { orderPage: number; orderPageSize: number; receiptPage: number; receiptPageSize: number };

const DASHBOARD_LIST_PAGE_SIZE = 10;

type DashboardSummary = {
  invoiceCount: number;
  unpaidTotal: number;
  pendingReceipts: number;
  pendingReceiptsAmount: number;
  waitingSwift: number;
  pendingDeletion: number;
  pendingRelocations?: number;
  recentReceipts: Array<{
    id: string;
    orderNo: string | null;
    receiptNo: string | null;
    usd: number;
    status: string;
  }>;
  recentDetails: Array<{
    id: string;
    itemCount: number;
    totalAmount: number;
    status: string;
  }>;
  releasedInvoices: DashboardReleasedInvoice[];
  customerOutstanding: DashboardCustomerOutstanding[];
  sourceDatesStale?: boolean;
  outstandingTotals?: { released: number; inTransit: number };
};

export function Dashboard() {
  const accountId = useStore().user?.id;
  return <DashboardContent key={accountId} />;
}

function DashboardContent() {
  const t = useTranslations('dashboard');
  const tx = useUiText();
  const requestText = useRequestText(tx);
  const { invoices, receipts, details, user } = useStore();
  const dashboardRequestGuard = useLatestRequestGuard();
  const customerSearchRequestGuard = useLatestRequestGuard();
  const customerHistoryRequestGuard = useLatestRequestGuard();
  const {
    pageSize: customerHistoryOrderPageSize,
    pageSizeOptions: customerHistoryOrderPageSizeOptions,
    savePageSize: saveCustomerHistoryOrderPageSize,
  } = useListPageSizePreference('customerHistoryOrders');
  const {
    pageSize: customerHistoryReceiptPageSize,
    pageSizeOptions: customerHistoryReceiptPageSizeOptions,
    savePageSize: saveCustomerHistoryReceiptPageSize,
  } = useListPageSizePreference('customerHistoryReceipts');
  const [summaryState, setSummary] = useState<{ userId: string | undefined; data: DashboardSummary } | null>(null);
  const summary = summaryState?.userId === user?.id ? summaryState?.data : null;
  const revision = useSyncExternalStore(subscribeLedgerData, ledgerDataRevision, () => 0);
  const [refreshCount, setRefreshCount] = useState(0);
  const requestRefresh = useCallback(() => setRefreshCount(current => current + 1), []);
  const historyRequest = useRef<{ userId: string | undefined; target: DashboardCustomerDetailTarget; pagination: HistoryPagination } | null>(null);
  const [layoutState, setLayoutState] = useState<{ userId: string; layout: DashboardLayoutPreference } | null>(() => {
    const cached = user?.id ? readClientUserPreferences(user.id) : null;
    return user && cached ? { userId: user.id, layout: cached.dashboardLayout } : null;
  });
  const dashboardLayout = layoutState?.userId === user?.id ? layoutState?.layout : null;
  const [layoutError, setLayoutError] = useState(false);
  const [releasedInvoicePage, setReleasedInvoicePage] = useState(1);
  const [newestReleasedFirst, setNewestReleasedFirst] = useState(false);
  const [customerOutstandingPage, setCustomerOutstandingPage] = useState(1);
  const [selectedReleasedInvoice, setSelectedReleasedInvoice] = useState<DashboardReleasedInvoice | null>(null);
  const [viewingReceiptImage, setViewingReceiptImage] = useState<ReceiptImagePreviewInfo | null>(null);
  const [customerSearchInput, setCustomerSearchInput] = useState('');
  const [customerSearchResult, setCustomerSearchResult] = useState<DashboardCustomerSearchResult | null>(null);
  const [customerSearchLoading, setCustomerSearchLoading] = useState(false);
  const [customerSearchError, setCustomerSearchError] = useState<string | null>(null);
  const [customerDetailTarget, setCustomerDetailTarget] = useState<DashboardCustomerDetailTarget | null>(null);
  const [customerDetailOutstanding, setCustomerDetailOutstanding] = useState<DashboardCustomerOutstanding | null>(null);
  const [customerHistory, setCustomerHistory] = useState<DashboardCustomerHistoryResponse | null>(null);
  const [customerHistoryLoading, setCustomerHistoryLoading] = useState(false);
  const [customerHistoryError, setCustomerHistoryError] = useState('');
  const [exporting, setExporting] = useState<'excel' | 'pdf' | null>(null);
  const loadSummary = useCallback(async () => {
    const requestToken = dashboardRequestGuard.nextToken();
    const requestedRevision = ledgerDataRevision();
    const userId = user?.id;
    if (userId) {
      const cached = readDashboardSummaryCache<DashboardSummary>(userId);
      if (cached) {
        setSummary({ userId, data: cached.value });
      }
    }
    try {
      const endpoint = 'dashboard?action=summary';
      const result = await revalidateLedgerData(userId + ':' + endpoint, () => apiCall(endpoint));
      if (!dashboardRequestGuard.isLatest(requestToken) || requestedRevision !== ledgerDataRevision()) return;
      if (result.success && result.data) {
        const next = result.data as DashboardSummary;
        if (userId) rememberDashboardSummary(userId, next);
        setSummary({ userId, data: next });
      }
    } catch { /* The last successfully loaded summary remains visible. */ }
  }, [dashboardRequestGuard, user?.id]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary, revision, refreshCount]);

  useEffect(() => {
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') requestRefresh(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [requestRefresh]);

  const loadDashboardPreferences = useCallback(async () => {
    const userId = user?.id;
    if (!userId) return;
    setLayoutError(false);
    try {
      const preferences = await loadClientUserPreferences();
      if (useStore.getState().user?.id !== userId) return;
      setLayoutState({ userId, layout: normalizeDashboardLayoutPreference(preferences.dashboardLayout) });
    } catch {
      if (useStore.getState().user?.id !== userId) return;
      setLayoutError(true);
    }
  }, [user?.id]);

  useEffect(() => {
    void loadDashboardPreferences();
  }, [loadDashboardPreferences]);

  const normalInvoices = invoices.filter((i) => i.invNo !== 'Un_Associated' && i.invNo !== 'DEPOSIT_POOL');
  const unpaidTotal = normalInvoices.reduce((sum, inv) => sum + Math.max(inv.invBalance, 0), 0);
  const invoiceCount = summary?.invoiceCount ?? normalInvoices.length;
  const pendingReceipts = summary?.pendingReceipts ?? receipts.filter(r => r.status === 'SR_Received').length;
  const pendingReceiptsAmount = summary?.pendingReceiptsAmount
    ?? receipts.filter(r => r.status === 'SR_Received').reduce((sum, receipt) => sum + Number(receipt.usd || 0), 0);
  const waitingSwift = summary?.waitingSwift ?? details.filter(d => d.status === 'Waiting_SWIFT').length;
  const recentReceipts = summary?.recentReceipts ?? receipts.slice(0, 5).map((receipt) => ({
    id: receipt.id,
    orderNo: receipt.orderNo,
    receiptNo: receipt.receiptNo,
    usd: receipt.usd,
    status: receipt.status,
  }));
  const recentDetails = summary?.recentDetails ?? details.slice(0, 5).map((detail) => ({
    id: detail.id,
    itemCount: detail.items.length,
    totalAmount: detail.totalAmount,
    status: detail.status,
  }));
  const releasedInvoices = summary?.releasedInvoices ?? [];
  const customerOutstanding = summary?.customerOutstanding ?? [];

  const releasedInvoiceTotalPages = Math.max(1, Math.ceil(releasedInvoices.length / DASHBOARD_LIST_PAGE_SIZE));
  const customerOutstandingTotalPages = Math.max(1, Math.ceil(customerOutstanding.length / DASHBOARD_LIST_PAGE_SIZE));
  const sortedReleasedInvoices = newestReleasedFirst
    ? [...releasedInvoices].sort((a, b) => b.releaseDate.localeCompare(a.releaseDate) || a.invNo.localeCompare(b.invNo))
    : releasedInvoices;
  const outstandingTotals = summary?.outstandingTotals ?? { released: 0, inTransit: 0 };
  const paginatedReleasedInvoices = sortedReleasedInvoices.slice(
    (releasedInvoicePage - 1) * DASHBOARD_LIST_PAGE_SIZE,
    releasedInvoicePage * DASHBOARD_LIST_PAGE_SIZE,
  );
  const paginatedCustomerOutstanding = customerOutstanding.slice(
    (customerOutstandingPage - 1) * DASHBOARD_LIST_PAGE_SIZE,
    customerOutstandingPage * DASHBOARD_LIST_PAGE_SIZE,
  );
  useEffect(() => {
    setReleasedInvoicePage((page) => Math.min(page, releasedInvoiceTotalPages));
  }, [releasedInvoiceTotalPages]);

  useEffect(() => {
    setCustomerOutstandingPage((page) => Math.min(page, customerOutstandingTotalPages));
  }, [customerOutstandingTotalPages]);
  
  const statCards: Partial<Record<DashboardCardId, {
    label: string;
    value: string | number;
    subValue?: string;
    color: string;
  }>> = {
    'invoice-balance': {
      label: tx(`账单总数 (${invoiceCount})`, `Invoice Balance (${invoiceCount})`),
      value: formatUsdAmount(summary?.unpaidTotal ?? unpaidTotal),
      color: 'text-blue-600',
    },
    'pending-receipts': {
      label: t('pendingReceipts'),
      value: pendingReceipts,
      subValue: formatUsdAmount(pendingReceiptsAmount),
      color: 'text-yellow-600',
    },
    'waiting-swift': {
      label: t('waitingSwift'),
      value: waitingSwift,
      color: 'text-orange-600',
    },
    'pending-approvals': {
      label: tx('待审批', 'Pending Approvals'),
      value: summary?.pendingDeletion ?? '—',
      color: 'text-red-600',
    },
  };

  const handleExport = async (format: 'excel' | 'pdf') => {
    try {
      setExporting(format);
      const response = await fetch(`/api/report?format=${format}`, {
        method: 'GET',
        credentials: 'include',
      });
      if (!response.ok) {
        alert(await getApiResponseErrorMessage(response, t('exportFailed')));
        return;
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      const ext = format === 'excel' ? 'xlsx' : 'pdf';
      a.href = url;
      a.download = `trading-ledger-report-${new Date().toISOString().slice(0, 10)}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      const successMessage = response.headers.get('x-success-message');
      if (successMessage) {
        try {
          alert(decodeURIComponent(successMessage));
        } catch {
          alert(successMessage);
        }
      }
    } catch {
      alert(t('exportFailedRetry'));
    } finally {
      setExporting(null);
    }
  };

  const loadCustomerSearch = useCallback(async (query: string) => {
    const trimmed = query.trim();
    if (!trimmed) {
      setCustomerSearchResult(null);
      setCustomerSearchError(tx('请输入客户搜索内容', 'Please enter a customer search value'));
      return;
    }

    const requestToken = customerSearchRequestGuard.nextToken();
    setCustomerSearchLoading(true);
    setCustomerSearchError(null);
    setCustomerSearchResult(null);
    try {
      const endpoint = `dashboard/customer-history-search?action=search&query=${encodeURIComponent(trimmed)}`;
      const result = await apiCall(endpoint);
      if (!customerSearchRequestGuard.isLatest(requestToken)) return;
      if (result.success && result.data) {
        setCustomerSearchResult(result.data as DashboardCustomerSearchResult);
      } else {
        setCustomerSearchError(String(result.message || result.error || tx('查询失败，请稍后重试', 'Search failed, please retry')));
      }
    } catch (error) {
      if (customerSearchRequestGuard.isLatest(requestToken)) {
        setCustomerSearchError(getErrorMessage(error, tx('查询失败，请稍后重试', 'Search failed, please retry')));
      }
    } finally {
      if (customerSearchRequestGuard.isLatest(requestToken)) {
        setCustomerSearchLoading(false);
      }
    }
  }, [customerSearchRequestGuard, tx]);

  const handleCustomerSearch = useCallback(() => {
    void loadCustomerSearch(customerSearchInput);
  }, [customerSearchInput, loadCustomerSearch]);

  const loadCustomerHistory = useCallback(async (
    target: DashboardCustomerDetailTarget,
    pagination: HistoryPagination,
    background = false,
  ) => {
    if (!target.customerId) return;
    const userId = user?.id;
    historyRequest.current = { userId, target, pagination };
    const requestedRevision = ledgerDataRevision();
    const cacheKey = userId
      ? makeCustomerHistoryCacheKey({ userId, customerId: target.customerId, ...pagination })
      : null;
    const cached = cacheKey ? readCustomerHistoryCache(cacheKey) : null;
    if (cached) {
      setCustomerHistory(cached.value);
      setCustomerDetailOutstanding(cached.value.outstanding === undefined ? target.previewOutstanding : cached.value.outstanding);
      if (cached.value.orderNames?.length) {
        setCustomerDetailTarget((current) => current?.customerId === target.customerId
          ? { ...current, title: cached.value.orderNames!.join(' / ') }
          : current);
      }
      setCustomerHistoryLoading(false);
    }
    const requestToken = customerHistoryRequestGuard.nextToken();
    const searchParams = new URLSearchParams({
      action: 'history',
      customerId: target.customerId,
      orderPage: String(pagination.orderPage),
      orderPageSize: String(pagination.orderPageSize),
      receiptPage: String(pagination.receiptPage),
      receiptPageSize: String(pagination.receiptPageSize),
    });

    setCustomerHistoryLoading(!cached && !background);
    setCustomerHistoryError('');
    try {
      const endpoint = `dashboard/customer-history-search?${searchParams.toString()}`;
      const result = await revalidateLedgerData(userId + ':' + endpoint, () => apiCall(endpoint));
      if (!customerHistoryRequestGuard.isLatest(requestToken) || requestedRevision !== ledgerDataRevision()) return;
      if (result.success && result.data) {
        const data = result.data as DashboardCustomerHistoryResponse;
        if (cacheKey) rememberCustomerHistory(cacheKey, data);
        setCustomerHistory(data);
        setCustomerDetailOutstanding(data.outstanding === undefined ? target.previewOutstanding : data.outstanding);
        if (data.orderNames?.length) {
          setCustomerDetailTarget((current) => current?.customerId === target.customerId
            ? { ...current, title: data.orderNames!.join(' / ') }
            : current);
        }
      } else {
        setCustomerHistoryError(String(result.message || result.error || requestText('加载失败', 'Load failed')));
      }
    } catch (error) {
      if (customerHistoryRequestGuard.isLatest(requestToken) && requestedRevision === ledgerDataRevision()) {
        setCustomerHistoryError(getErrorMessage(error, requestText('加载失败', 'Load failed')));
      }
    } finally {
      if (customerHistoryRequestGuard.isLatest(requestToken) && requestedRevision === ledgerDataRevision()) {
        setCustomerHistoryLoading(false);
      }
    }
  }, [customerHistoryRequestGuard, requestText, user?.id]);

  useEffect(() => {
    const current = historyRequest.current;
    if (current && current.userId === user?.id) void loadCustomerHistory(current.target, current.pagination, true);
  }, [loadCustomerHistory, user?.id, revision, refreshCount]);

  const openCustomerDetail = useCallback((target: DashboardCustomerDetailTarget) => {
    historyRequest.current = null;
    customerHistoryRequestGuard.nextToken();
    setCustomerDetailTarget(target);
    setCustomerDetailOutstanding(target.previewOutstanding);
    setCustomerHistory(null);
    setCustomerHistoryError('');
    if (!target.customerId) return;
    void loadCustomerHistory(target, {
      orderPage: 1,
      orderPageSize: customerHistoryOrderPageSize,
      receiptPage: 1,
      receiptPageSize: customerHistoryReceiptPageSize,
    });
  }, [customerHistoryOrderPageSize, customerHistoryReceiptPageSize, customerHistoryRequestGuard, loadCustomerHistory]);

  const openCustomerHistory = useCallback((customer: DashboardCustomerSearchItem) => {
    openCustomerDetail({
      customerId: customer.customerId,
      title: customer.orderNames.join(' / ') || customer.mark || '-',
      customerMark: customer.mark || '-',
      previewOutstanding: null,
    });
  }, [openCustomerDetail]);

  const changeCustomerOrderHistoryPage = (orderPage: number) => {
    if (!customerDetailTarget?.customerId) return;
    void loadCustomerHistory(customerDetailTarget, {
      orderPage,
      orderPageSize: customerHistory?.orderPagination?.pageSize || customerHistoryOrderPageSize,
      receiptPage: customerHistory?.receiptPagination?.page || 1,
      receiptPageSize: customerHistory?.receiptPagination?.pageSize || customerHistoryReceiptPageSize,
    });
  };

  const changeCustomerReceiptHistoryPage = (receiptPage: number) => {
    if (!customerDetailTarget?.customerId) return;
    void loadCustomerHistory(customerDetailTarget, {
      orderPage: customerHistory?.orderPagination?.page || 1,
      orderPageSize: customerHistory?.orderPagination?.pageSize || customerHistoryOrderPageSize,
      receiptPage,
      receiptPageSize: customerHistory?.receiptPagination?.pageSize || customerHistoryReceiptPageSize,
    });
  };

  const changeCustomerOrderHistoryPageSize = (pageSize: number) => {
    if (!customerDetailTarget?.customerId) return;
    saveCustomerHistoryOrderPageSize(pageSize);
    void loadCustomerHistory(customerDetailTarget, {
      orderPage: 1,
      orderPageSize: pageSize,
      receiptPage: customerHistory?.receiptPagination?.page || 1,
      receiptPageSize: customerHistory?.receiptPagination?.pageSize || customerHistoryReceiptPageSize,
    });
  };

  const changeCustomerReceiptHistoryPageSize = (pageSize: number) => {
    if (!customerDetailTarget?.customerId) return;
    saveCustomerHistoryReceiptPageSize(pageSize);
    void loadCustomerHistory(customerDetailTarget, {
      orderPage: customerHistory?.orderPagination?.page || 1,
      orderPageSize: customerHistory?.orderPagination?.pageSize || customerHistoryOrderPageSize,
      receiptPage: 1,
      receiptPageSize: pageSize,
    });
  };

  const openCustomerHistoryReceiptImage = (receipt: CustomerOrderHistoryReceipt) => {
    if (!receipt.imageUrl) return;
    setViewingReceiptImage({
      ...getReceiptImageUrls(receipt.id, receipt.imageUrl),
      alt: tx('收据图片', 'Receipt image'),
      orderNo: receipt.orderNo || '-',
      invNo: receipt.boundInvNo || receipt.invNo || '-',
      creator: receipt.creatorName || receipt.creatorEmail || '-',
    });
  };

  const renderDashboardCard = (cardId: DashboardCardId) => {
    if (cardId === 'bank-transfer-swifts') {
      return user?.id ? <BankTransferSwiftsCard key={user.id} tx={tx} /> : null;
    }
    const stat = statCards[cardId];
    if (stat) {
      const approvals = cardId === 'pending-approvals';
      const relocations = summary?.pendingRelocations;
      const card = (
        <Card className="h-full min-w-0 gap-3 py-4">
          <CardHeader className="px-4">
            <CardDescription>{stat.label}</CardDescription>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-4 tabular-nums">
            <p className={`text-3xl font-bold whitespace-nowrap ${stat.color}`}>{stat.value}</p>
            {stat.subValue && (
              <p className="whitespace-nowrap text-right text-lg font-semibold">{stat.subValue}</p>
            )}
            {approvals && user?.role === 'ADMIN' && relocations != null && (
              <p className="basis-full text-sm text-muted-foreground">
                {tx(`其中订单转移 ${relocations} 笔`, `Including ${relocations} order relocation${relocations === 1 ? '' : 's'}`)}
              </p>
            )}
          </CardContent>
        </Card>
      );
      return approvals && (user?.role === 'ADMIN' || user?.role === 'SALES')
        ? <Link href={getWorkspacePath('deletions')} prefetch={false}
            className="block min-w-0 rounded-xl hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring">{card}</Link>
        : card;
    }

    if (cardId === 'released-unpaid-invoices') {
      return (
        <Card className="@container/receivables min-w-0 gap-4 py-4">
          <CardHeader className="min-w-0 grid-cols-1 gap-2 px-4 @min-[28rem]/receivables:grid-cols-[minmax(0,1fr)_auto]">
            <div className="space-y-2">
              <CardTitle>{tx('已放单未结清发票', 'Released Unpaid Invoices')}</CardTitle>
              <Button variant="outline" size="sm" aria-pressed={newestReleasedFirst} onClick={() => {
                setNewestReleasedFirst(current => !current);
                setReleasedInvoicePage(1);
              }}>{newestReleasedFirst ? tx('最新放单优先', 'Most recently released') : tx('最久优先', 'Oldest first')}</Button>
            </div>
            <div className="text-sm tabular-nums @min-[28rem]/receivables:text-right">
              <p className="font-semibold">{tx('总计', 'Total')}: {formatUsdCents(outstandingTotals.released)}</p>
              <p className="text-muted-foreground">{releasedInvoices.length} {tx('张账单', 'invoices')}</p>
            </div>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-1 flex-col gap-3 px-4">
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>INV NO</TableHead>
                    <TableHead>{tx('放单日期', 'Release Date')}</TableHead>
                    <TableHead>{tx('已过天数', 'Days')}</TableHead>
                    <TableHead>{tx('未收金额', 'Outstanding')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paginatedReleasedInvoices.map((invoice) => (
                    <TableRow key={invoice.id}>
                      <TableCell>
                        <button
                          type="button"
                          className="font-medium text-blue-700 underline-offset-2 hover:underline"
                          onClick={() => setSelectedReleasedInvoice(invoice)}
                        >
                          {invoice.invNo}
                        </button>
                      </TableCell>
                      <TableCell>{formatAppDate(invoice.releaseDate)}</TableCell>
                      <TableCell>{invoice.daysSinceRelease}</TableCell>
                      <TableCell className="font-medium text-red-600">{formatUsdCents(invoice.outstanding)}</TableCell>
                    </TableRow>
                  ))}
                  {releasedInvoices.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={4} className="py-6 text-center text-muted-foreground">
                        {tx('暂无已放单未结清发票', 'No released unpaid invoices')}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
            <DashboardCardPagination
              page={releasedInvoicePage}
              totalPages={releasedInvoiceTotalPages}
              totalItems={releasedInvoices.length}
              tx={tx}
              onPrevious={() => setReleasedInvoicePage((current) => Math.max(1, current - 1))}
              onNext={() => setReleasedInvoicePage((current) => Math.min(releasedInvoiceTotalPages, current + 1))}
            />
          </CardContent>
        </Card>
      );
    }

    if (cardId === 'customer-outstanding-ranking') {
      return (
        <Card className="@container/receivables min-w-0 gap-4 py-4">
          <CardHeader className="min-w-0 grid-cols-1 gap-2 px-4 @min-[28rem]/receivables:grid-cols-[minmax(0,1fr)_auto]">
            <div className="space-y-1">
              <CardTitle>{tx('客户欠款排行', 'Customer Outstanding Ranking')}</CardTitle>
              <CardDescription>{tx('按客人 ORDER_NAME 汇总所有未结清余额', 'Outstanding balance grouped by customer ORDER_NAME')}</CardDescription>
            </div>
            <div className="text-sm font-semibold tabular-nums @min-[28rem]/receivables:text-right">
              <p>{tx('已放单总计', 'Released Total')}: {formatUsdCents(outstandingTotals.released)}</p>
              <p>{tx('运输中总计', 'In Transit Total')}: {formatUsdCents(outstandingTotals.inTransit)}</p>
            </div>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-1 flex-col gap-3 px-4">
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>ORDER_NAME</TableHead>
                    <TableHead>{tx('未结清订单数', 'Unpaid Orders')}</TableHead>
                    <TableHead>{tx('欠款合计', 'Outstanding Total')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paginatedCustomerOutstanding.map((customer) => (
                    <TableRow key={customer.customerKey}>
                      <TableCell>
                        <button
                          type="button"
                          className="font-medium text-blue-700 underline-offset-2 hover:underline"
                          onClick={() => {
                            openCustomerDetail({
                              customerId: customer.customerId,
                              title: customer.customerLabel,
                              customerMark: customer.customerMark,
                              previewOutstanding: customer,
                            });
                          }}
                        >
                          {formatOrderNameDisplay(customer.customerLabel)}
                        </button>
                      </TableCell>
                      <TableCell>{customer.orders.length}</TableCell>
                      <TableCell className="font-medium text-red-600">{formatUsdCents(customer.totalOutstanding)}</TableCell>
                    </TableRow>
                  ))}
                  {customerOutstanding.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={3} className="py-6 text-center text-muted-foreground">
                        {tx('暂无客户欠款', 'No customer outstanding balance')}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
            <DashboardCardPagination
              page={customerOutstandingPage}
              totalPages={customerOutstandingTotalPages}
              totalItems={customerOutstanding.length}
              tx={tx}
              onPrevious={() => setCustomerOutstandingPage((current) => Math.max(1, current - 1))}
              onNext={() => setCustomerOutstandingPage((current) => Math.min(customerOutstandingTotalPages, current + 1))}
            />
          </CardContent>
        </Card>
      );
    }

    if (cardId === 'order-receipt-search') {
      const customerRows = customerSearchResult?.items ?? [];
      return (
        <Card data-testid="dashboard-customer-history-search-card" className="flex flex-col">
          <CardHeader>
            <CardTitle>{tx('客户历史订单/付款搜索', 'Customer Order & Payment History')}</CardTitle>
            <CardDescription>{tx('按 MARK、ORDER NAME、NAME 或具体 ORDER NO 查找客户', 'Find customers by MARK, ORDER NAME, NAME, or exact ORDER NO')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex-1 space-y-1">
                <Label htmlFor="dashboard-customer-history-search-input">{tx('客户搜索', 'Customer search')}</Label>
                <Input
                  id="dashboard-customer-history-search-input"
                  value={customerSearchInput}
                  onChange={(event) => setCustomerSearchInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      handleCustomerSearch();
                    }
                  }}
                  placeholder={tx('例如：PIKIN、Mamadou、PIKIN-20', 'Example: PIKIN, Mamadou, PIKIN-20')}
                />
              </div>
              <Button onClick={handleCustomerSearch} disabled={customerSearchLoading}>
                {customerSearchLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                {tx('查询', 'Search')}
              </Button>
            </div>

            {customerSearchError && (
              <Alert variant="destructive"><AlertDescription>{customerSearchError}</AlertDescription></Alert>
            )}

            {customerSearchResult && (
            <div
              data-testid="dashboard-customer-search-results"
              className="max-h-[176px] overflow-x-auto overflow-y-auto rounded-md border"
            >
              <Table>
                <TableHeader className="sticky top-0 z-10 bg-background">
                  <TableRow>
                    <TableHead>MARK</TableHead>
                    <TableHead>ORDER NAME</TableHead>
                    <TableHead>NAME</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {customerRows.map((customer) => (
                    <TableRow key={customer.customerId}>
                      <TableCell className="whitespace-nowrap">
                        <button
                          type="button"
                          className="font-medium text-blue-700 underline-offset-2 hover:underline"
                          onClick={() => openCustomerHistory(customer)}
                        >
                          {customer.mark || '-'}
                        </button>
                      </TableCell>
                      <TableCell>
                        <div className="flex min-w-[9rem] flex-wrap gap-x-2 gap-y-1">
                          {customer.orderNames.length > 0 ? customer.orderNames.map((orderName) => (
                          <button
                            key={orderName}
                            type="button"
                            className="font-medium text-blue-700 underline-offset-2 hover:underline"
                            onClick={() => openCustomerHistory(customer)}
                          >
                            {formatOrderNameDisplay(orderName)}
                          </button>
                          )) : '-'}
                        </div>
                      </TableCell>
                      <TableCell>
                        <button
                          type="button"
                          className="text-left font-medium text-blue-700 underline-offset-2 hover:underline"
                          onClick={() => openCustomerHistory(customer)}
                        >
                          {customer.name || '-'}
                        </button>
                      </TableCell>
                    </TableRow>
                  ))}
                  {customerRows.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={3} className="py-6 text-center text-muted-foreground">
                        {tx('未找到匹配客户', 'No matching customers')}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
            )}
          </CardContent>
        </Card>
      );
    }

    if (cardId === 'customer-analytics') {
      return <CustomerAnalyticsCard key={user?.id} userId={user?.id} refreshKey={revision + ':' + refreshCount} />;
    }

    if (cardId === 'recent-receipts') {
      return (
        <Card>
          <CardHeader>
            <CardTitle>{t('recentReceipts')}</CardTitle>
          </CardHeader>
          <CardContent>
            <ScrollArea className="h-64">
              {recentReceipts.map((receipt) => (
                <div key={receipt.id} className="flex justify-between items-center py-2 border-b">
                  <div>
                    <p className="font-medium">{receipt.orderNo ? formatOrderNameDisplay(receipt.orderNo) : receipt.receiptNo || t('unnamed')}</p>
                    <p className="text-sm text-gray-500">{formatUsdAmount(receipt.usd)}</p>
                  </div>
                  <Badge>{receipt.status}</Badge>
                </div>
              ))}
              {recentReceipts.length === 0 && <p className="text-gray-500 text-center py-4">{t('empty')}</p>}
            </ScrollArea>
          </CardContent>
        </Card>
      );
    }

    if (cardId === 'recent-payment-details') {
      return (
        <Card>
          <CardHeader>
            <CardTitle>{t('recentDetails')}</CardTitle>
          </CardHeader>
          <CardContent>
            <ScrollArea className="h-64">
              {recentDetails.map((detail) => (
                <div key={detail.id} className="flex justify-between items-center py-2 border-b">
                  <div>
                    <p className="font-medium">{t('detailItems', { count: detail.itemCount })}</p>
                    <p className="text-sm text-gray-500">{t('total', { value: formatUsdAmount(detail.totalAmount) })}</p>
                  </div>
                  <Badge variant={detail.status === 'ERROR' ? 'destructive' : 'default'}>{detail.status}</Badge>
                </div>
              ))}
              {recentDetails.length === 0 && <p className="text-gray-500 text-center py-4">{t('empty')}</p>}
            </ScrollArea>
          </CardContent>
        </Card>
      );
    }

    return null;
  };

  const visibleDashboardSections = (dashboardLayout?.sections || [])
    .map((section) => ({ ...section, cards: section.cards.filter((card) => card.visible) }))
    .filter((section) => section.visible && section.cards.length > 0);

  const renderDashboardSection = (section: DashboardLayoutPreference['sections'][number]) => {
    if (section.id === 'summary') {
      return (
        <div key={section.id} className="grid min-w-0 grid-cols-1 gap-3 @min-[32rem]/workspace:grid-cols-2 @min-[68rem]/workspace:grid-cols-4">
          {section.cards.map((card) => <React.Fragment key={card.id}>{renderDashboardCard(card.id)}</React.Fragment>)}
        </div>
      );
    }
    if (section.id === 'analysis') {
      return (
        <div key={section.id} className="grid min-w-0 grid-cols-1 gap-4 @min-[76rem]/workspace:grid-cols-2">
          {section.cards.map((card) => <React.Fragment key={card.id}>{renderDashboardCard(card.id)}</React.Fragment>)}
        </div>
      );
    }
    if (section.id === 'recent') {
      return (
        <div key={section.id} className="grid min-w-0 grid-cols-1 gap-4 @min-[56rem]/workspace:grid-cols-2">
          {section.cards.map((card) => <React.Fragment key={card.id}>{renderDashboardCard(card.id)}</React.Fragment>)}
        </div>
      );
    }
    return null;
  };

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 className="text-2xl font-bold">{t('title')}</h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={requestRefresh}>
            <RefreshCw className="mr-2 h-4 w-4" aria-hidden />
            {tx('刷新仪表盘', 'Refresh Dashboard')}
          </Button>
          <Button
            variant="outline"
            onClick={() => handleExport('excel')}
            disabled={exporting !== null}
            data-testid="dashboard-export-excel"
          >
            {exporting === 'excel' ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
            {t('exportExcel')}
          </Button>
          <Button
            variant="outline"
            onClick={() => handleExport('pdf')}
            disabled={exporting !== null}
            data-testid="dashboard-export-pdf"
          >
            {exporting === 'pdf' ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
            {t('exportPdf')}
          </Button>
        </div>
      </div>
      {summary?.sourceDatesStale && <p role="status" className="text-sm text-muted-foreground">
        {tx('部分来源账单日期暂未核实，统计使用上次已知日期。', 'Some source invoice dates are unverified. Totals use the last known dates.')}
      </p>}
      {visibleDashboardSections.map(renderDashboardSection)}
      {!dashboardLayout && <div className="min-h-64 rounded-lg border p-6" data-testid="dashboard-layout-placeholder" aria-busy={!layoutError}>
        {layoutError ? <Button variant="outline" onClick={() => void loadDashboardPreferences()}>{tx('重试加载布局', 'Retry loading layout')}</Button> : <Loader2 className="h-5 w-5 animate-spin" />}
      </div>}

      <Dialog open={!!selectedReleasedInvoice} onOpenChange={(open) => {
        if (!open) setSelectedReleasedInvoice(null);
      }}>
        <DialogContent className="flex max-h-[calc(100dvh-1rem)] max-w-3xl flex-col">
          <DialogHeader>
            <DialogTitle>{selectedReleasedInvoice?.invNo}</DialogTitle>
            <DialogDescription>
              {tx('该发票下所有 ORDER_NAME，按 OUT STANDING 从高到低排序', 'All ORDER_NAME rows under this invoice, sorted by OUT STANDING from high to low')}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>ORDER_NAME</TableHead>
                    <TableHead>INV AMOUNT</TableHead>
                    <TableHead>OUT STANDING</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(selectedReleasedInvoice?.orders ?? []).map((order) => (
                    <TableRow key={order.orderId}>
                      <TableCell className="font-medium">{formatOrderNameDisplay(order.orderNo)}{order.pendingDue ? <span className="block text-xs text-amber-900 dark:text-amber-300">{tx('转移审批中','Pending approval')} · {formatUsdAmount(order.pendingDue)}</span>:null}</TableCell>
                      <TableCell>{formatUsdAmount(order.amount)}</TableCell>
                      <TableCell className="font-medium text-red-600">{formatUsdAmount(order.outstanding)}</TableCell>
                    </TableRow>
                  ))}
                  {(selectedReleasedInvoice?.orders.length ?? 0) === 0 && (
                    <TableRow>
                      <TableCell colSpan={3} className="py-6 text-center text-muted-foreground">
                        {tx('暂无订单', 'No orders')}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <DashboardCustomerDetailDialog
        open={Boolean(customerDetailTarget)}
        customerId={customerDetailTarget?.customerId ?? null}
        title={customerDetailTarget?.title ?? ''}
        customerMark={customerDetailTarget?.customerMark ?? customerDetailOutstanding?.customerMark}
        outstanding={customerDetailOutstanding}
        tx={tx}
        unboundMessage={tx(
          '该订单尚未关联客户，无法显示客户历史。请先修复客户关联。',
          'Customer history is unavailable because this order is not linked to a customer.',
        )}
        historyProps={{
          loading: customerHistoryLoading,
          error: customerHistoryError,
          history: customerHistory,
          tx,
          orderPageSizeOptions: customerHistoryOrderPageSizeOptions,
          receiptPageSizeOptions: customerHistoryReceiptPageSizeOptions,
          onOrderPreviousPage: () => changeCustomerOrderHistoryPage(Math.max(1, (customerHistory?.orderPagination?.page || 1) - 1)),
          onOrderNextPage: () => changeCustomerOrderHistoryPage((customerHistory?.orderPagination?.page || 1) + 1),
          onOrderPageSizeChange: changeCustomerOrderHistoryPageSize,
          onReceiptPreviousPage: () => changeCustomerReceiptHistoryPage(Math.max(1, (customerHistory?.receiptPagination?.page || 1) - 1)),
          onReceiptNextPage: () => changeCustomerReceiptHistoryPage((customerHistory?.receiptPagination?.page || 1) + 1),
          onReceiptPageSizeChange: changeCustomerReceiptHistoryPageSize,
          onOpenReceiptImage: openCustomerHistoryReceiptImage,
        }}
        onOpenChange={(open) => {
          if (open) return;
          historyRequest.current = null;
          customerHistoryRequestGuard.nextToken();
          setCustomerDetailTarget(null);
          setCustomerDetailOutstanding(null);
          setCustomerHistory(null);
          setCustomerHistoryError('');
        }}
      />

      <ReceiptImagePreviewDialog
        image={viewingReceiptImage}
        tx={tx}
        onOpenChange={(open) => {
          if (!open) setViewingReceiptImage(null);
        }}
      />
    </div>
  );
}
