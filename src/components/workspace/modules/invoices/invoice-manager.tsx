'use client';

import { OrderPaymentHistoryDialog } from './components/order-payment-history-dialog';
import React, { useEffect, useState } from 'react';
import { filterInvoicesByMissingDates } from '@/lib/invoice-date-filter';
import { useStore } from '@/lib/store';
import { useUiText } from '@/components/workspace/shared';
import { ImportResultDialog } from '@/components/workspace/components/import-result-dialog';
import {
  CreateInvoiceDialog,
  EditOrderDialog,
  InvoiceList,
  InvoiceSearchCard,
  InvoiceToolbar,
  RematchDialog,
  TransferBalanceDialog,
} from './components';
import { useInvoiceActions, useInvoiceCustomerLookup, useInvoiceImport, useInvoiceOrderForms, useInvoiceTools, useInvoiceViewState } from './hooks';

export function InvoiceManager() {
  const tx = useUiText();
  const { invoices, setInvoices, setLoading, user } = useStore();
  const { search, setSearch, expandedInvoices, invoiceImportInputRef, loadInvoices, toggleInvoice, authorizedInvoices, currentListVerified } = useInvoiceViewState({
    setInvoices,
    setLoading,
    adminId: user?.role === 'ADMIN' ? user.id : null,
  });
  const [missingDates, setMissingDates] = useState({ release: false, ship: false });
  const filteredInvoices = filterInvoicesByMissingDates(authorizedInvoices ?? invoices, missingDates, currentListVerified);

  const { loadCustomerCandidates } = useInvoiceCustomerLookup();
  const {
    showDialog,
    invNo,
    setInvNo,
    shipDate,
    setShipDate,
    releaseDate,
    setReleaseDate,
    orders,
    formError,
    setFormError,
    resetCreateInvoiceDialog,
    handleCreateDialogOpenChange,
    addOrderRow,
    updateOrder,
    removeOrder,
    selectCreateInvoiceCustomer,
    editingOrder,
    setEditingOrder,
    showOrderDialog,
    orderFormError,
    setOrderFormError,
    editingOrderCandidates,
    handleOrderDialogOpenChange,
    openEditOrder,
    handleEditingOrderMarkChange,
    selectEditingOrderCustomer,
    addingOrderToInvoice,
    addError,
    setAddError,
    newOrderNo,
    newOrderAmount,
    setNewOrderAmount,
    newOrderCustomerMark,
    newOrderCustomerName,
    newOrderCustomerId,
    newOrderCustomerCandidates,
    startAddOrder,
    handleNewOrderNoChange,
    handleNewOrderCustomerMarkChange,
    selectNewOrderCustomer,
    resetAddOrderForm,
  } = useInvoiceOrderForms(loadCustomerCandidates);
  const {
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
  } = useInvoiceTools(tx, loadInvoices, user);
  const {
    invoiceImporting,
    showInvoiceImportIssues,
    setShowInvoiceImportIssues,
    invoiceIssueSubmitting,
    invoiceImportMessage,
    invoiceImportTable,
    invoiceImportColumns,
    handleInvoiceExcelImport,
    retryInvoiceIssueRows,
    closeInvoiceImportDialog,
  } = useInvoiceImport(tx, loadInvoices, invoiceImportInputRef);
  const {
    submitting,
    downloadInvoiceImportTemplate,
    openInvoiceImportPicker,
    handleCreateInvoice,
    handleUpdateOrder,
    handleDeleteOrder,
    handleDeleteInvoice,
    handleAddOrder,
  } = useInvoiceActions({
    tx,
    invoiceImportInputRef,
    loadInvoices,
    invNo,
    shipDate,
    releaseDate,
    orders,
    setFormError,
    handleCreateDialogOpenChange,
    resetCreateInvoiceDialog,
    editingOrder,
    setOrderFormError,
    handleOrderDialogOpenChange,
    addingOrderToInvoice,
    setAddError,
    newOrderNo,
    newOrderAmount,
    newOrderCustomerMark,
    newOrderCustomerName,
    newOrderCustomerId,
    resetAddOrderForm,
  });

  useEffect(() => {
    loadInvoices();
  }, [loadInvoices]);

  useEffect(() => {
    if (user?.role === 'ADMIN') {
      void loadBranchAdminOptions();
    }
  }, [loadBranchAdminOptions, user?.role]);

  const canWriteInvoices = user?.role === 'ADMIN';
  const isAdmin = user?.role === 'ADMIN';

  return (
    <div className="space-y-2 pb-[env(safe-area-inset-bottom)] @min-[1120px]/workspace:space-y-6">
      <InvoiceToolbar
        isManager={canWriteInvoices}
        invoiceImporting={invoiceImporting}
        rematchLoading={rematchLoading}
        tx={tx}
        inputRef={invoiceImportInputRef}
        onFileChange={(file) => void handleInvoiceExcelImport(file)}
        onDownloadTemplate={downloadInvoiceImportTemplate}
        onOpenImport={openInvoiceImportPicker}
        onOpenRematch={openRematchDialog}
        onOpenCreate={() => handleCreateDialogOpenChange(true)}
      />

      <InvoiceSearchCard
        search={search}
        tx={tx}
        onSearchChange={setSearch}
        onSearchSubmit={(value) => {
          setSearch(value);
          void loadInvoices(value);
        }}
        missingDates={missingDates}
        onMissingDatesChange={setMissingDates}
        unverified={filteredInvoices.unverified}
        onReset={() => { setSearch(''); setMissingDates({ release: false, ship: false }); }}
      />

      <InvoiceList
        onSourceChanged={() => loadInvoices()}
        invoices={filteredInvoices.rows}
        expandedInvoices={expandedInvoices}
        isManager={canWriteInvoices}
        isAdmin={isAdmin}
        addingOrderToInvoice={addingOrderToInvoice}
        branchAdminOptions={branchAdminOptions}
        branchAdminLoading={branchAdminLoading}
        assigningInvoiceId={assigningInvoiceId}
        invoiceBranchAdminSelections={invoiceBranchAdminSelections}
        newOrderNo={newOrderNo}
        newOrderAmount={newOrderAmount}
        newOrderCustomerMark={newOrderCustomerMark}
        newOrderCustomerId={newOrderCustomerId}
        newOrderCustomerCandidates={newOrderCustomerCandidates}
        addError={addError}
        editingInvoiceDateId={editingInvoiceDateId}
        editingInvoiceShipDate={editingInvoiceShipDate}
        editingInvoiceReleaseDate={editingInvoiceReleaseDate}
        invoiceDateSaving={invoiceDateSaving}
        submitting={submitting}
        tx={tx}
        onToggleInvoice={toggleInvoice}
        onOpenInvoiceDateEditor={openInvoiceDateEditor}
        onInvoiceBranchAdminSelect={selectInvoiceBranchAdmin}
        onAssignInvoiceBranchAdmin={assignInvoiceBranchAdmin}
        onEditingInvoiceShipDateChange={setEditingInvoiceShipDate}
        onEditingInvoiceReleaseDateChange={setEditingInvoiceReleaseDate}
        onClearInvoiceDates={clearInvoiceDateInputs}
        onSaveInvoiceDates={saveInvoiceDates}
        onCancelInvoiceDateEditor={cancelInvoiceDateEditor}
        onStartAddOrder={startAddOrder}
        onNewOrderNoChange={handleNewOrderNoChange}
        onNewOrderAmountChange={setNewOrderAmount}
        onNewOrderCustomerMarkChange={handleNewOrderCustomerMarkChange}
        onNewOrderCustomerSelect={selectNewOrderCustomer}
        onSubmitAddOrder={handleAddOrder}
        onCancelAddOrder={resetAddOrderForm}
        onOpenOrderHistory={openOrderHistory}
        onOpenTransfer={openTransferDialog}
        onOpenEditOrder={openEditOrder}
        onDeleteOrder={handleDeleteOrder}
        onDeleteInvoice={handleDeleteInvoice}
        canDelete={currentListVerified && isAdmin && (user.level === 1 || user.level === 2)}
      />

      <CreateInvoiceDialog
        open={showDialog}
        submitting={submitting}
        formError={formError}
        invNo={invNo}
        shipDate={shipDate}
        releaseDate={releaseDate}
        orders={orders}
        tx={tx}
        onOpenChange={handleCreateDialogOpenChange}
        onInvNoChange={setInvNo}
        onShipDateChange={setShipDate}
        onReleaseDateChange={setReleaseDate}
        onOrderChange={updateOrder}
        onOrderCustomerSelect={selectCreateInvoiceCustomer}
        onAddOrderRow={addOrderRow}
        onRemoveOrder={removeOrder}
        onSubmit={handleCreateInvoice}
      />

      <EditOrderDialog
        open={showOrderDialog}
        submitting={submitting}
        error={orderFormError}
        order={editingOrder}
        candidates={editingOrderCandidates}
        tx={tx}
        onOpenChange={handleOrderDialogOpenChange}
        onOrderChange={setEditingOrder}
        onMarkChange={handleEditingOrderMarkChange}
        onCandidateSelect={selectEditingOrderCustomer}
        onSubmit={handleUpdateOrder}
      />

      <TransferBalanceDialog
        open={showTransferDialog}
        submitting={transferSubmitting}
        error={transferError}
        transferFromOrder={transferFromOrder}
        transferToOrderNo={transferToOrderNo}
        transferAmount={transferAmount}
        transferSourceId={transferSourceId}
        transferSources={transferSources}
        transferSourcesLoading={transferSourcesLoading}
        transferAvailable={transferAvailable}
        transferReceiver={transferReceiver}
        operatorName={user?.name?.trim()}
        onTransferSourceChange={setTransferSourceId}
        onTransferReceiverChange={setTransferReceiver}
        tx={tx}
        onOpenChange={handleTransferDialogOpenChange}
        onTransferToOrderNoChange={setTransferToOrderNo}
        onTransferAmountChange={setTransferAmount}
        onSubmit={handleTransferBalance}
      />

      {historyOrder && <OrderPaymentHistoryDialog key={historyOrder.id} orderId={historyOrder.id}
        title={historyOrder.title} tx={tx} onClose={() => setHistoryOrder(null)} />}

      <ImportResultDialog
        open={showInvoiceImportIssues}
        onOpenChange={(open) => { if (!open) closeInvoiceImportDialog(); else setShowInvoiceImportIssues(true); }}
        title={tx('账单导入问题行处理', 'Invoice Import Issue Rows')}
        description={invoiceImportMessage || tx('请查看导入结果，失败行可编辑后重试。', 'Check import results. Failed rows can be edited and retried.')}
        filter={invoiceImportTable.filter}
        onFilterChange={invoiceImportTable.setFilter}
        rows={invoiceImportTable.pagedRows}
        columns={invoiceImportColumns}
        attemptCount={invoiceImportTable.attemptCount}
        page={invoiceImportTable.page}
        totalPages={invoiceImportTable.totalPages}
        onPageChange={invoiceImportTable.setPage}
        onClose={closeInvoiceImportDialog}
        onRetry={retryInvoiceIssueRows}
        retrying={invoiceIssueSubmitting}
        retryDisabled={invoiceImportTable.latestFailedRows.length === 0}
      />

      <RematchDialog
        open={showRematchDialog}
        groups={rematchGroups}
        poolRepairs={poolRepairs}
        targetInvoices={rematchTargetInvoices}
        poolSelections={poolSelections}
        selections={rematchSelections}
        applying={applyingRematch}
        tx={tx}
        onOpenChange={setShowRematchDialog}
        onSelectionChange={updateRematchSelection}
        onPoolSelectionChange={updatePoolSelection}
        onApply={handleRematchApply}
      />
    </div>
  );
}
