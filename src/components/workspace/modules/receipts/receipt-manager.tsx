'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { useStore, type Receipt } from '@/lib/store';
import { useLocale } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { MoneyInput } from '@/components/workspace/modules/shared/money-input';
import { ResponsiveFilterCard } from '@/components/workspace/modules/shared/responsive-filter-card';
import { useListPageSizePreference } from '@/components/workspace/modules/shared/use-list-page-size-preference';
import { submitSearchOnEnter } from '@/components/workspace/shared/search-key';
import {
  apiCall,
  lookupOrderContextByOrderNo,
  peekPrefetchedApiResult,
  rememberPrefetchedApiResult,
  useLatestRequestGuard,
  useUiText,
} from '@/components/workspace/shared';
import { getReceiptImageUrls } from '@/components/workspace/api/client';
import {
  ReceiptDirectCreateDialog,
  ReceiptDirectImageConfirmDialog,
  ReceiptEditDialog,
  ReceiptGeneratorLaunchDialog,
  ReceiptImagePreviewDialog,
  ReceiptList,
  ReceiptUploadDialog,
} from './components';
import type { ReceiptEditSuggestion } from './components/receipt-edit-dialog';
import { useReceiptCustomerLookup, useReceiptForms, useReceiptActions, useReceiptGenerator } from './hooks';
import type { ReceiptEditablePatch } from '@/lib/receipt-edit-types';
import { Plus, Upload, PenSquare } from 'lucide-react';
import { ledgerStatusLabel } from '@/lib/ledger-status-label';

const receiptStatusOptions = ['SIGNING_PENDING', 'SR_Received', 'Waiting_SWIFT', 'Bank_Transfer', 'RECEIVED', 'TRANSFERRED', 'VOIDED'] as const;
const defaultReceiptStatuses = receiptStatusOptions.filter((status) => status !== 'RECEIVED' && status !== 'TRANSFERRED' && status !== 'VOIDED');

type ReceiptFilterState = {
  search: string;
  statuses: string[];
  dateFrom: string;
  dateTo: string;
  amount: string;
};

const defaultAppliedFilters: ReceiptFilterState = {
  search: '',
  statuses: defaultReceiptStatuses,
  dateFrom: '',
  dateTo: '',
  amount: '',
};

export function ReceiptManager() {
  const tx = useUiText();
  const locale = useLocale();
  const { receipts, setReceipts, loading, setLoading, user } = useStore();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string[]>(defaultReceiptStatuses);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [amount, setAmount] = useState('');
  const [appliedFilters, setAppliedFilters] = useState<ReceiptFilterState>(defaultAppliedFilters);
  const [filterRequestVersion, setFilterRequestVersion] = useState(0);
  const [showEditDialog, setShowEditDialog] = useState(false);
  const [editingReceiptId, setEditingReceiptId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<ReceiptEditablePatch>({
    receiptNo: null,
    date: null,
    orderNo: null,
    invNo: null,
    customerMark: null,
    payer: null,
    tel: null,
  });
  const [editSuggestion, setEditSuggestion] = useState<ReceiptEditSuggestion | null>(null);
  const [editSuggestionLoading, setEditSuggestionLoading] = useState(false);
  
  // 分页
  const [currentPage, setCurrentPage] = useState(1);
  const { pageSize, pageSizeOptions, savePageSize } = useListPageSizePreference('receipt');
  const totalPages = Math.max(1, Math.ceil(receipts.length / pageSize));
  const paginatedReceipts = receipts.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const receiptRequestGuard = useLatestRequestGuard();

  const { loadCustomerCandidates } = useReceiptCustomerLookup();
  const {
    showUpload,
    showDirectCreate,
    ocrResult,
    setOcrResult,
    ocrCustomerMark,
    setOcrCustomerMark,
    ocrCustomerName,
    setOcrCustomerName,
    ocrCustomerId,
    setOcrCustomerId,
    ocrCustomerCandidates,
    setOcrCustomerCandidates,
    imagePreview,
    setImagePreview,
    selectedFile,
    setSelectedFile,
    savedImagePath,
    setSavedImagePath,
    ocrUploadStatus,
    setOcrUploadStatus,
    ocrUploadMessage,
    setOcrUploadMessage,
    ocrUploadProgress,
    setOcrUploadProgress,
    error,
    setError,
    directForm,
    setDirectForm,
    directCustomerCandidates,
    directSavedImagePath,
    setDirectSavedImagePath,
    directUploadedImageName,
    setDirectUploadedImageName,
    pendingDirectImageSelection,
    setPendingDirectImageSelection,
    directUploadStatus,
    setDirectUploadStatus,
    directUploadMessage,
    setDirectUploadMessage,
    directUploadProgress,
    setDirectUploadProgress,
    directInvConflict,
    directInvConflictCount,
    directDestinationStatus,
    ocrInvConflict,
    ocrInvConflictCount,
    ocrDestinationStatus,
    viewingImage,
    setViewingImage,
    handleShowUploadChange,
    handleShowDirectCreateChange,
    handleOcrCustomerMarkChange,
    handleOcrCustomerSelect,
    handleDirectCustomerMarkChange,
    handleDirectCustomerSelect,
    resetDirectForm,
  } = useReceiptForms(loadCustomerCandidates);
  const loadReceipts = useCallback(async () => {
    const requestToken = receiptRequestGuard.nextToken();
    setLoading(true);
    const params = new URLSearchParams();
    const trimmedSearch = appliedFilters.search.trim();
    if (trimmedSearch) params.set('search', trimmedSearch);
    for (const status of appliedFilters.statuses) params.append('status', status);
    if (!appliedFilters.statuses.length) params.set('statusSelection', 'none');
    if (appliedFilters.dateFrom) params.set('dateFrom', appliedFilters.dateFrom);
    if (appliedFilters.dateTo) params.set('dateTo', appliedFilters.dateTo);
    if (appliedFilters.amount) params.set('amount', appliedFilters.amount);
    const query = params.toString();
    const endpoint = `receipt${query ? `?${query}` : ''}`;
    const canUsePrefetch =
      !trimmedSearch &&
      appliedFilters.statuses.length === defaultReceiptStatuses.length &&
      appliedFilters.statuses.every((status) => defaultReceiptStatuses.includes(status as typeof defaultReceiptStatuses[number])) &&
      !appliedFilters.dateFrom &&
      !appliedFilters.dateTo &&
      !appliedFilters.amount;
    const cachedResult = canUsePrefetch ? peekPrefetchedApiResult<{ success?: boolean; data?: Receipt[] }>(endpoint) : null;
    if (cachedResult?.success && Array.isArray(cachedResult.data) && receiptRequestGuard.isLatest(requestToken)) {
      setReceipts(cachedResult.data);
      setLoading(false);
    }
    const result = await apiCall(endpoint);
    if (!receiptRequestGuard.isLatest(requestToken)) return;
    if (result.success) {
      setReceipts(result.data);
      if (canUsePrefetch) {
        rememberPrefetchedApiResult(endpoint, result);
      }
    }
    setLoading(false);
  }, [appliedFilters, receiptRequestGuard, setLoading, setReceipts]);

  const canUseReceiptGenerator = Boolean(user && user.role !== 'USER');
  const {
    previousOpening, newOpening,buyerId,setBuyerId,
    showGeneratorLaunch,
    setShowGeneratorLaunch,
    generatorOrderNo,
    setGeneratorOrderNo,
    generatorUsdAmount,
    setGeneratorUsdAmount,
    generatorReceiptNo,
    onReceiptCreated,
    generatorPaymentMode,
    setGeneratorPaymentMode,
    generatorFraisStatus,
    setGeneratorFraisStatus,
    generatorPaymentType,
    setGeneratorPaymentType,
    generatorReceivedBy,
    setGeneratorReceivedBy,
    generatorContext,
    generatorContextLoading,
    generatorCreating,
    generatorError,
    resetGeneratorState,
    createGeneratorSession,
    resumeGeneratorSession,
  } = useReceiptGenerator({
    tx,
    loadReceipts,
    setError,
    userId: user?.id ?? null,
    canUseReceiptGenerator,
  });

  const {
    uploading,
    directUploading,
    submitting,
    handleFileSelect,
    handleConfirm,
    handleDirectImageSelect,
    handleConfirmDirectImageUpload,
    handleMarkReceived,
    handleDirectCreate,
    handleDeleteReceipt,
    handleReverseTransfer,
    handleSubmitReceiptEdit,
  } = useReceiptActions({
    tx,
    loadReceipts,
    onReceiptCreated,
    loadReceiptEditRequests: useCallback(async () => {}, []),
    selectedFile,
    ocrResult,
    ocrCustomerMark,
    ocrCustomerName,
    ocrCustomerId,
    savedImagePath,
    directSavedImagePath,
    directForm,
    pendingDirectImageSelection,
    setOcrResult,
    setOcrCustomerMark,
    setOcrCustomerName,
    setOcrCustomerId,
    setOcrCustomerCandidates,
    setImagePreview,
    setSelectedFile,
    setSavedImagePath,
    setDirectSavedImagePath,
    setDirectUploadedImageName,
    setPendingDirectImageSelection,
    setOcrUploadStatus,
    setOcrUploadMessage,
    setOcrUploadProgress,
    setDirectUploadStatus,
    setDirectUploadMessage,
    setDirectUploadProgress,
    setError,
    handleShowUploadChange,
    handleShowDirectCreateChange,
    resetDirectForm,
  });

  useEffect(() => {
    loadReceipts();
  }, [filterRequestVersion, loadReceipts]);

  const resetToFirstPage = () => setCurrentPage(1);

  const toggleStatusFilter = (status: string) => {
    setStatusFilter((prev) => (
      prev.includes(status) ? prev.filter((item) => item !== status) : [...prev, status]
    ));
    resetToFirstPage();
  };

  const applyFilters = (searchOverride?: string) => {
    const nextSearch = searchOverride ?? search;
    setAppliedFilters({
      search: nextSearch,
      statuses: statusFilter,
      dateFrom,
      dateTo,
      amount,
    });
    resetToFirstPage();
    setFilterRequestVersion((version) => version + 1);
  };

  const resetFilters = () => {
    setSearch('');
    setStatusFilter(defaultReceiptStatuses);
    setDateFrom('');
    setDateTo('');
    setAmount('');
    setAppliedFilters(defaultAppliedFilters);
    resetToFirstPage();
    setFilterRequestVersion((version) => version + 1);
  };

  const handlePageSizeChange = (nextPageSize: number) => {
    savePageSize(nextPageSize);
    setCurrentPage(1);
  };

  const getStatusBadge = (status: string) => {
    const colors: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
      'SIGNING_PENDING': 'destructive',
      'SR_Received': 'secondary',
      'Waiting_SWIFT': 'outline',
      'Bank_Transfer': 'default',
      'RECEIVED': 'default'
    };
    return <Badge variant={colors[status] || 'default'}>{ledgerStatusLabel(status, tx)}</Badge>;
  };

  const isAdmin = user?.role === 'ADMIN';
  const canEditReceipts = user?.role === 'ADMIN' || user?.role === 'SALES';
  const statusSummary = statusFilter.length === receiptStatusOptions.length
    ? tx('全部状态', 'All statuses')
    : tx(`已选 ${statusFilter.length} 个状态`, `${statusFilter.length} statuses`);
  const toEditableDateValue = (value: string | null | undefined) => {
    if (!value) return null;
    const trimmed = value.trim();
    const matched = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    return matched ? matched[1] : trimmed;
  };
  const normalizeSuggestionText = (value: string | null | undefined) => String(value || '').trim();
  const buildEditSuggestion = useCallback((form: ReceiptEditablePatch, context: Awaited<ReturnType<typeof lookupOrderContextByOrderNo>>): ReceiptEditSuggestion | null => {
    const suggestion: ReceiptEditSuggestion = {
      orderNo: context.orderSuggestion?.orderNo || null,
      invNo: context.invoiceSuggestion?.invNo || null,
      customerMark: context.matchedCustomer?.mark || null,
      payer: context.payerSuggestion || null,
      tel: context.phoneSuggestion || null,
    };
    const hasChangedValue = (Object.keys(suggestion) as Array<keyof ReceiptEditSuggestion>).some((key) => {
      const value = normalizeSuggestionText(suggestion[key]);
      if (!value) return false;
      return value !== normalizeSuggestionText(form[key]);
    });
    return hasChangedValue ? suggestion : null;
  }, []);

  const openEditDialog = (receipt: Receipt) => {
    setEditingReceiptId(receipt.id);
    setEditForm({
      receiptNo: receipt.receiptNo ?? null,
      date: toEditableDateValue(receipt.date),
      orderNo: receipt.order?.orderNo ?? receipt.orderNo ?? null,
      invNo: receipt.invNo ?? null,
      customerMark: receipt.customerMark ?? null,
      payer: receipt.payer ?? null,
      tel: receipt.tel ?? null,
    });
    setShowEditDialog(true);
    setEditSuggestion(null);
    setEditSuggestionLoading(false);
    setError(null);
  };

  const closeEditDialog = () => {
    if (submitting) return;
    setShowEditDialog(false);
    setEditingReceiptId(null);
    setEditSuggestion(null);
    setEditSuggestionLoading(false);
  };

  useEffect(() => {
    if (!showEditDialog) return undefined;
    const orderNo = editForm.orderNo?.trim() || '';
    if (!orderNo) {
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setEditSuggestionLoading(true);
      void lookupOrderContextByOrderNo(orderNo)
        .then((context) => {
          if (cancelled) return;
          setEditSuggestion(buildEditSuggestion(editForm, context));
        })
        .catch(() => {
          if (cancelled) return;
          setEditSuggestion(null);
        })
        .finally(() => {
          if (!cancelled) setEditSuggestionLoading(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [buildEditSuggestion, editForm, showEditDialog]);

  const adoptEditSuggestion = () => {
    if (!editSuggestion) return;
    setEditForm((prev) => ({
      ...prev,
      orderNo: editSuggestion.orderNo || prev.orderNo,
      invNo: editSuggestion.invNo || prev.invNo,
      customerMark: editSuggestion.customerMark || prev.customerMark,
      payer: editSuggestion.payer || prev.payer,
      tel: editSuggestion.tel || prev.tel,
    }));
    setEditSuggestion(null);
    setEditSuggestionLoading(false);
  };

  const submitReceiptEdit = async () => {
    if (!editingReceiptId) return;
    const outcome = await handleSubmitReceiptEdit({
      receiptId: editingReceiptId,
      data: editForm,
      isAdmin,
    });
    if (outcome.success) {
      closeEditDialog();
    }
  };

  return (
    <div className="space-y-2 pb-[env(safe-area-inset-bottom)] @min-[1120px]/workspace:space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h2 className="text-lg font-bold @min-[1120px]/workspace:text-2xl">{tx('收据管理', 'Receipt Management')}</h2>
        <div
          data-testid="receipt-manager-primary-actions"
          className="grid w-full auto-cols-fr grid-flow-col text-sm gap-1.5 [&_button]:min-h-10 [&_button]:gap-1 [&_button]:px-1 @min-[560px]/workspace:flex @min-[560px]/workspace:w-auto @min-[560px]/workspace:[&_button]:px-3"
        >
          <Button variant="outline" aria-label={tx('直接创建', 'Create Directly')} onClick={() => handleShowDirectCreateChange(true)}>
            <Plus className="size-4" />
            <span className="@min-[560px]/workspace:hidden">{tx('创建', 'Create')}</span>
            <span className="hidden @min-[560px]/workspace:inline">{tx('直接创建', 'Create Directly')}</span>
          </Button>
          {canUseReceiptGenerator && (
            <Button variant="outline" aria-label={tx('生成签名收据', 'Generate Signed Receipt')} onClick={() => setShowGeneratorLaunch(true)}>
              <PenSquare className="size-4" />
              <span className="@min-[560px]/workspace:hidden">{tx('生成', 'Generate')}</span>
              <span className="hidden @min-[560px]/workspace:inline">{tx('生成签名收据', 'Generate Signed Receipt')}</span>
            </Button>
          )}
          <Button aria-label={tx('上传收据', 'Upload Receipt')} onClick={() => handleShowUploadChange(true)}>
            <Upload className="size-4" />
            <span className="@min-[560px]/workspace:hidden">{tx('上传', 'Upload')}</span>
            <span className="hidden @min-[560px]/workspace:inline">{tx('上传收据', 'Upload Receipt')}</span>
          </Button>
        </div>
      </div>

      {error && !showDirectCreate && !showUpload && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="[@media(max-height:500px)]:[&_div[data-testid=receipt-mobile-filter-bar]]:flex [@media(max-height:500px)]:[&_div[data-expanded=false]]:hidden [@media(max-height:500px)]:[&_div[data-expanded=true]>div:first-child]:hidden">
      <ResponsiveFilterCard
        testIdPrefix="receipt"
        filterLabel={tx('筛选', 'Filters')}
        renderSearch={() => (
          <Input
            placeholder={tx('搜索收据号/单号/付款人', 'Search receipt/order/payer')}
            value={search}
            onChange={(e) => { setSearch(e.target.value); resetToFirstPage(); }}
            onKeyDown={(event) => submitSearchOnEnter(event, (value) => {
              setSearch(value);
              applyFilters(value);
            })}
          />
        )}
        renderMobileSearchAction={() => (
          <Button onClick={() => applyFilters()}>{tx('查询', 'Search')}</Button>
        )}
        renderFilters={() => (
          <>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="outline" className="justify-between" aria-label={tx('状态筛选', 'Status Filter')}>
                  <span>{tx('状态筛选', 'Status Filter')}</span>
                  <span className="text-xs text-muted-foreground">{statusSummary}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-72">
                <div className="mb-3 flex items-center justify-between text-sm font-medium">
                  {tx('状态筛选', 'Status Filter')}
                  <Label className="flex items-center gap-2">
                    <input type="checkbox" aria-label={tx('全选状态', 'Select all statuses')}
                      checked={statusFilter.length === receiptStatusOptions.length}
                      ref={element => { if (element) element.indeterminate = statusFilter.length > 0 && statusFilter.length < receiptStatusOptions.length; }}
                      onChange={() => { setStatusFilter(statusFilter.length === receiptStatusOptions.length ? [] : [...receiptStatusOptions]); resetToFirstPage(); }} />
                    {tx('全选', 'All')}
                  </Label>
                </div>
                <div className="grid gap-2">
                  {receiptStatusOptions.map((status) => (
                    <Label key={status} className="flex items-center gap-2 text-sm font-normal">
                      <input
                        type="checkbox"
                        data-status={status}
                        checked={statusFilter.includes(status)}
                        onChange={() => toggleStatusFilter(status)}
                      />
                      <span>{ledgerStatusLabel(status, tx)}</span>
                    </Label>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
            <Input type="date" lang={locale === 'en' ? 'en-CA' : 'zh-CN'} title={tx('开始日期', 'Start date')} aria-label={tx('开始日期', 'Start date')} value={dateFrom} onChange={(e) => { setDateFrom(e.target.value); resetToFirstPage(); }} />
            <Input type="date" lang={locale === 'en' ? 'en-CA' : 'zh-CN'} title={tx('结束日期', 'End date')} aria-label={tx('结束日期', 'End date')} value={dateTo} onChange={(e) => { setDateTo(e.target.value); resetToFirstPage(); }} />
            <MoneyInput placeholder={tx('准确金额', 'Exact amount')} value={amount} onValueChange={(value) => { setAmount(value); resetToFirstPage(); }} />
          </>
        )}
        renderActions={() => (
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              onClick={resetFilters}
            >
              {tx('重置筛选', 'Reset Filters')}
            </Button>
            <Button onClick={() => applyFilters()}>{tx('查询', 'Search')}</Button>
          </div>
        )}
      />

      </div>
      <ReceiptList
        receipts={receipts}
        paginatedReceipts={paginatedReceipts}
        currentPage={currentPage}
        totalPages={totalPages}
        isAdmin={isAdmin}
        currentUserId={user?.id || null}
        canEdit={canEditReceipts}
        canResumeSigning={canUseReceiptGenerator}
        tx={tx}
        getStatusBadge={getStatusBadge}
        onViewImage={(receipt) => {
          if (!receipt.imageUrl) return;
          setViewingImage({
            ...getReceiptImageUrls(receipt.id, receipt.imageUrl),
            alt: tx('收据图片', 'Receipt image'),
            orderNo: receipt.order?.orderNo || receipt.orderNo || '-',
            invNo: receipt.invoiceCancelled ? tx('原票已撤销', 'Original invoice cancelled') : receipt.order?.invoice?.invNo || receipt.invNo || '-',
            creator: receipt.creator?.name || receipt.creator?.email || '-',
          });
        }}
        onEditReceipt={openEditDialog}
        onMarkReceived={handleMarkReceived}
        onDeleteReceipt={handleDeleteReceipt}
        onReverseTransfer={handleReverseTransfer}
        onResumeSigning={resumeGeneratorSession}
        onPreviousPage={() => setCurrentPage((page) => Math.max(1, page - 1))}
        onNextPage={() => setCurrentPage((page) => Math.min(totalPages, page + 1))}
        pageSize={pageSize}
        pageSizeOptions={pageSizeOptions}
        onPageSizeChange={handlePageSizeChange}
      />

      <ReceiptGeneratorLaunchDialog
        previousOpening={previousOpening} buyerId={buyerId} onBuyer={setBuyerId}
        onNewOpening={newOpening}
        open={showGeneratorLaunch}
        orderNo={generatorOrderNo}
        usdAmount={generatorUsdAmount}
        receiptNo={generatorReceiptNo}
        paymentMode={generatorPaymentMode}
        fraisStatus={generatorFraisStatus}
        paymentType={generatorPaymentType}
        receivedBy={generatorReceivedBy}
        loadingContext={generatorContextLoading}
        creatingSession={generatorCreating}
        error={generatorError}
        context={generatorContext}
        tx={tx}
        onOpenChange={(open) => {
          if (!open) resetGeneratorState();
          else setShowGeneratorLaunch(true);
        }}
        onOrderNoChange={setGeneratorOrderNo}
        onUsdAmountChange={setGeneratorUsdAmount}
        onPaymentModeChange={setGeneratorPaymentMode}
        onFraisStatusChange={setGeneratorFraisStatus}
        onPaymentTypeChange={setGeneratorPaymentType}
        onReceivedByChange={setGeneratorReceivedBy}
        onSubmit={createGeneratorSession}
      />

      <ReceiptUploadDialog
        open={showUpload}
        uploading={uploading}
        submitting={submitting}
        error={error}
        imagePreview={imagePreview}
        ocrResult={ocrResult}
        ocrCustomerMark={ocrCustomerMark}
        ocrCustomerId={ocrCustomerId}
        ocrCustomerCandidates={ocrCustomerCandidates}
        ocrInvConflict={ocrInvConflict}
        ocrInvConflictCount={ocrInvConflictCount}
        destinationStatus={ocrDestinationStatus}
        ocrUploadStatus={ocrUploadStatus}
        ocrUploadMessage={ocrUploadMessage}
        ocrUploadProgress={ocrUploadProgress}
        tx={tx}
        onOpenChange={handleShowUploadChange}
        onFileSelect={handleFileSelect}
        onOcrResultChange={setOcrResult}
        onOcrCustomerMarkChange={handleOcrCustomerMarkChange}
        onOcrCustomerSelect={handleOcrCustomerSelect}
        onConfirm={handleConfirm}
      />

      <ReceiptDirectCreateDialog
        open={showDirectCreate}
        locale={locale}
        form={directForm}
        customerCandidates={directCustomerCandidates}
        tx={tx}
        uploadedImageName={directUploadedImageName}
        directUploading={directUploading}
        directUploadStatus={directUploadStatus}
        directUploadMessage={directUploadMessage}
        directUploadProgress={directUploadProgress}
        invConflict={directInvConflict}
        invConflictCount={directInvConflictCount}
        destinationStatus={directDestinationStatus}
        error={error}
        onOpenChange={handleShowDirectCreateChange}
        onFormChange={setDirectForm}
        onCustomerMarkChange={handleDirectCustomerMarkChange}
        onCustomerSelect={handleDirectCustomerSelect}
        onImageSelect={handleDirectImageSelect}
        onSubmit={handleDirectCreate}
      />

      <ReceiptDirectImageConfirmDialog
        selection={pendingDirectImageSelection}
        tx={tx}
        uploading={directUploading}
        uploadMessage={directUploadMessage}
        uploadProgress={directUploadProgress}
        onOpenChange={(open) => {
          if (!open && !directUploading) {
            setPendingDirectImageSelection(null);
          }
        }}
        onConfirm={handleConfirmDirectImageUpload}
      />

      <ReceiptImagePreviewDialog
        image={viewingImage}
        tx={tx}
        onOpenChange={(open) => {
          if (!open) setViewingImage(null);
        }}
      />

      <ReceiptEditDialog
        open={showEditDialog}
        locale={locale}
        form={editForm}
        suggestion={editSuggestion}
        suggestionLoading={Boolean(editForm.orderNo?.trim()) && editSuggestionLoading}
        submitting={submitting}
        isAdmin={isAdmin}
        tx={tx}
        onOpenChange={(open) => {
          if (!open) closeEditDialog();
          else setShowEditDialog(true);
        }}
        onFormChange={(next) => {
          if ((next.orderNo || '') !== (editForm.orderNo || '')) {
            setEditSuggestion(null);
            setEditSuggestionLoading(false);
          }
          setEditForm(next);
        }}
        onAdoptSuggestion={adoptEditSuggestion}
        onSubmit={() => {
          void submitReceiptEdit();
        }}
      />
    </div>
  );
}
