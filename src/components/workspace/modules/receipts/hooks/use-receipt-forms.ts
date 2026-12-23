'use client';

import { useEffect, useRef, useState } from 'react';
import { fetchServerDate, lookupOrderContextByOrderNo, type CustomerCandidate } from '@/components/workspace/shared';
import type { ReceiptEntryDestination } from '@/lib/payment-type-classifier';
import type { ReceiptImagePreviewInfo } from '../components/receipt-image-preview-dialog';
import {
  EMPTY_RECEIPT_DIRECT_FORM,
  type DirectImageUploadStatus,
  type PendingDirectImageSelection,
  type ReceiptDirectForm,
  type ReceiptOcrUploadStatus,
} from '../types';

type OrderContext = Awaited<ReturnType<typeof lookupOrderContextByOrderNo>>;
type DestinationResult = { orderNo: string; state: ReceiptEntryDestination | 'unavailable' };
export type ReceiptDestinationStatus = DestinationResult['state'] | 'checking' | null;

function lookupReceiptEntry(orderNo: string, onResult: (context: OrderContext | null) => void) {
  const controller = new AbortController();
  let active = true;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timeout = setTimeout(() => controller.abort(), 5000);
    void lookupOrderContextByOrderNo(orderNo, { receiptEntry: true, signal: controller.signal }).then(
      (context) => { if (active) onResult(context); },
      () => { if (active) onResult(null); },
    ).finally(() => clearTimeout(timeout));
  }, 260);
  return () => {
    active = false;
    clearTimeout(timer);
    clearTimeout(timeout);
    controller.abort();
  };
}

function destinationStatus(orderNo: string, isDeposit: boolean, result: DestinationResult | null): ReceiptDestinationStatus {
  const normalized = orderNo.trim();
  if (!normalized || isDeposit) return null;
  return result?.orderNo === normalized ? result.state : 'checking';
}

export type LoadReceiptCustomerCandidates = (
  mark: string,
  setter: (rows: CustomerCandidate[]) => void,
  setDefaultName?: (value: string) => void,
  setDefaultId?: (value: string) => void,
) => void;

export function useReceiptForms(loadCustomerCandidates: LoadReceiptCustomerCandidates) {
  const [showUpload, setShowUpload] = useState(false);
  const directBuyerOrder=useRef('');
  const ocrBuyerOrder=useRef('');
  const [showDirectCreate, setShowDirectCreate] = useState(false);
  const [ocrResult, setOcrResult] = useState<Record<string, unknown> | null>(null);
  const [ocrCustomerMark, setOcrCustomerMark] = useState('');
  const [ocrCustomerName, setOcrCustomerName] = useState('');
  const [ocrCustomerId, setOcrCustomerId] = useState('');
  const [ocrCustomerCandidates, setOcrCustomerCandidates] = useState<CustomerCandidate[]>([]);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [savedImagePath, setSavedImagePath] = useState<{ path: string; name: string } | null>(null);
  const [ocrUploadStatus, setOcrUploadStatus] = useState<ReceiptOcrUploadStatus>('idle');
  const [ocrUploadMessage, setOcrUploadMessage] = useState<string | null>(null);
  const [ocrUploadProgress, setOcrUploadProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [directForm, setDirectForm] = useState<ReceiptDirectForm>({ ...EMPTY_RECEIPT_DIRECT_FORM });
  const [directCustomerCandidates, setDirectCustomerCandidates] = useState<CustomerCandidate[]>([]);
  const [directSavedImagePath, setDirectSavedImagePath] = useState<{ path: string; name: string } | null>(null);
  const [directUploadedImageName, setDirectUploadedImageName] = useState('');
  const [pendingDirectImageSelection, setPendingDirectImageSelection] = useState<PendingDirectImageSelection | null>(null);
  const [directUploadStatus, setDirectUploadStatus] = useState<DirectImageUploadStatus>('idle');
  const [directUploadMessage, setDirectUploadMessage] = useState<string | null>(null);
  const [directUploadProgress, setDirectUploadProgress] = useState<number | null>(null);
  const [directInvConflict, setDirectInvConflict] = useState(false);
  const [directInvConflictCount, setDirectInvConflictCount] = useState(0);
  const [ocrInvConflict, setOcrInvConflict] = useState(false);
  const [ocrInvConflictCount, setOcrInvConflictCount] = useState(0);
  const [directDestination, setDirectDestination] = useState<DestinationResult | null>(null);
  const [ocrDestination, setOcrDestination] = useState<DestinationResult | null>(null);
  const ocrOrderNo = typeof ocrResult?.orderNo === 'string' ? ocrResult.orderNo : '';
  const [viewingImage, setViewingImage] = useState<ReceiptImagePreviewInfo | null>(null);

  useEffect(() => {
    if (!showDirectCreate) return;
    void fetchServerDate().then((serverDate) => {
      setDirectForm((prev) => ({ ...prev, date: serverDate }));
    });
  }, [showDirectCreate]);

  useEffect(() => {
    if (!showDirectCreate) return;
    const currentOrderNo = directForm.orderNo;
    if(directBuyerOrder.current&&directBuyerOrder.current!==currentOrderNo.trim()){
      directBuyerOrder.current='';
      queueMicrotask(()=>{
        setDirectCustomerCandidates([]);
        setDirectForm(p=>({...p,customerId:'',customerMark:'',customerName:'',payer:'',tel:''}));
      });
    }
    if (!currentOrderNo.trim()) {
      queueMicrotask(() => {
        setDirectInvConflict(false);
        setDirectInvConflictCount(0);
      });
      return;
    }
    return lookupReceiptEntry(currentOrderNo, (context) => {
        if (!context) {
          setDirectDestination({ orderNo: currentOrderNo.trim(), state: 'unavailable' });
          return;
        }
        const suggestedOrderNo = context.orderSuggestion?.orderNo?.trim();
        setDirectDestination({ orderNo: currentOrderNo.trim(), state: context.receiptDestination ?? 'unavailable' });
        if (suggestedOrderNo && suggestedOrderNo !== currentOrderNo.trim()) {
          setDirectForm((prev) => (
            prev.orderNo.trim() === currentOrderNo.trim()
              ? { ...prev, orderNo: suggestedOrderNo }
              : prev
          ));
        }
        if (context.invoiceSuggestion?.invNo) {
          setDirectForm((prev) => ({ ...prev, invNo: context.invoiceSuggestion?.invNo || prev.invNo }));
          setDirectInvConflict(Boolean(context.invoiceSuggestion.conflict));
          setDirectInvConflictCount(context.invoiceSuggestion.count);
        } else {
          setDirectForm((prev) => ({ ...prev, invNo: '' }));
          setDirectInvConflict(false);
          setDirectInvConflictCount(0);
        }

        if(context.buyers?.length){
         const b=context.buyers.length===1?context.buyers[0]:null;
         directBuyerOrder.current=currentOrderNo.trim();
         setDirectCustomerCandidates(context.buyers);
         setDirectForm(p=>({...p,customerMark:b?.mark||'',customerName:b?.name||'',customerId:b?.id||'',tel:b?.phone||'',payer:b?.displayName||b?.name||''}));
         return;
        }
        const matched = context.matchedCustomer;
        if (context.phoneSuggestion) {
          setDirectForm((prev) => ({ ...prev, tel: context.phoneSuggestion || prev.tel }));
        }
        if (context.payerSuggestion) {
          setDirectForm((prev) => ({ ...prev, payer: context.payerSuggestion || prev.payer }));
        }
        if (!matched) return;
        setDirectForm((prev) => ({
          ...prev,
          customerMark: matched.mark,
          customerName: matched.name || prev.customerName,
          customerId: matched.customerId || prev.customerId,
        }));
        loadCustomerCandidates(
          matched.mark,
          (rows) => setDirectCustomerCandidates(rows),
          (resolvedName) => setDirectForm((prev) => ({ ...prev, customerName: resolvedName })),
          (resolvedId) => setDirectForm((prev) => ({ ...prev, customerId: resolvedId })),
        );
    });
  }, [directForm.orderNo, showDirectCreate, loadCustomerCandidates]);

  useEffect(() => {
    if (!showUpload) return;
    const currentOrderNo = ocrOrderNo;
    if(ocrBuyerOrder.current&&ocrBuyerOrder.current!==currentOrderNo.trim()){
      ocrBuyerOrder.current='';
      queueMicrotask(()=>{
        setOcrCustomerCandidates([]);setOcrCustomerName('');setOcrCustomerMark('');setOcrCustomerId('');
        setOcrResult(p=>p?{...p,tel:'',payer:''}:p);
      });
    }
    if (!currentOrderNo.trim()) {
      queueMicrotask(() => {
        setOcrInvConflict(false);
        setOcrInvConflictCount(0);
      });
      return;
    }
    return lookupReceiptEntry(currentOrderNo, (context) => {
        if (!context) {
          setOcrDestination({ orderNo: currentOrderNo.trim(), state: 'unavailable' });
          return;
        }
        const suggestedOrderNo = context.orderSuggestion?.orderNo?.trim();
        setOcrDestination({ orderNo: currentOrderNo.trim(), state: context.receiptDestination ?? 'unavailable' });
        if (suggestedOrderNo && suggestedOrderNo !== currentOrderNo.trim()) {
          setOcrResult((prev) => (
            prev && typeof prev.orderNo === 'string' && prev.orderNo.trim() === currentOrderNo.trim()
              ? { ...prev, orderNo: suggestedOrderNo }
              : prev
          ));
        }
        if (context.invoiceSuggestion?.invNo) {
          setOcrResult((prev) => prev ? ({ ...prev, invNo: context.invoiceSuggestion?.invNo || prev.invNo }) : prev);
          setOcrInvConflict(Boolean(context.invoiceSuggestion.conflict));
          setOcrInvConflictCount(context.invoiceSuggestion.count);
        } else {
          setOcrInvConflict(false);
          setOcrInvConflictCount(0);
        }

        if(context.buyers?.length){
         const b=context.buyers.length===1?context.buyers[0]:null;
         ocrBuyerOrder.current=currentOrderNo.trim();
         setOcrCustomerCandidates(context.buyers);setOcrCustomerId(b?.id||'');setOcrCustomerMark(b?.mark||'');setOcrCustomerName(b?.name||'');
         setOcrResult(p=>p?{...p,tel:b?.phone||'',payer:b?.displayName||b?.name||''}:p);
         return;
        }
        const matched = context.matchedCustomer;
        if (context.phoneSuggestion) {
          setOcrResult((prev) => prev ? ({ ...prev, tel: context.phoneSuggestion || prev.tel }) : prev);
        }
        if (context.payerSuggestion) {
          setOcrResult((prev) => prev ? ({ ...prev, payer: context.payerSuggestion || prev.payer }) : prev);
        }
        if (!matched) return;
        setOcrCustomerMark(matched.mark);
        setOcrCustomerName(matched.name);
        setOcrCustomerId(matched.customerId);
        loadCustomerCandidates(matched.mark, setOcrCustomerCandidates, setOcrCustomerName, setOcrCustomerId);
    });
  }, [ocrOrderNo, showUpload, loadCustomerCandidates]);

  const resetOcrUploadState = () => {
    setOcrUploadStatus('idle');
    setOcrUploadMessage(null);
    setOcrUploadProgress(null);
  };

  const resetDirectUploadState = () => {
    setDirectUploadStatus('idle');
    setDirectUploadMessage(null);
    setDirectUploadProgress(null);
  };

  const handleShowUploadChange = (open: boolean) => {
    setShowUpload(open);
    if (!open) {
      setError(null);
      setOcrResult(null);
      setImagePreview(null);
      setSavedImagePath(null);
      setOcrCustomerMark('');
      setOcrCustomerName('');
      setOcrCustomerId('');
      ocrBuyerOrder.current='';
      setOcrCustomerCandidates([]);
      setOcrInvConflict(false);
      setOcrInvConflictCount(0);
      setOcrDestination(null);
      resetOcrUploadState();
    }
  };

  const handleShowDirectCreateChange = (open: boolean) => {
    setShowDirectCreate(open);
    if (!open) {
      setError(null);
      setDirectCustomerCandidates([]);
      setDirectSavedImagePath(null);
      setDirectUploadedImageName('');
      setPendingDirectImageSelection(null);
      resetDirectUploadState();
      setDirectInvConflict(false);
      setDirectInvConflictCount(0);
      setDirectDestination(null);
    }
  };

  const handleOcrCustomerMarkChange = (value: string) => {
    setOcrCustomerMark(value);
    setOcrCustomerName('');
    setOcrCustomerId('');
    loadCustomerCandidates(value, setOcrCustomerCandidates, setOcrCustomerName, setOcrCustomerId);
  };

  const handleOcrCustomerSelect = (customerId: string) => {
    setOcrCustomerId(customerId);
    const selected = ocrCustomerCandidates.find((candidate) => candidate.id === customerId);
    setOcrCustomerName(selected?.orderName || '');
    if(selected&&'balance' in selected){setOcrCustomerMark(selected.mark);setOcrResult(p=>p?{...p,tel:selected.phone||'',payer:selected.displayName||selected.orderName}:p)}
  };

  const handleDirectCustomerMarkChange = (value: string) => {
    setDirectForm((prev) => ({ ...prev, customerMark: value, customerName: '', customerId: '' }));
    loadCustomerCandidates(
      value,
      (rows) => setDirectCustomerCandidates(rows),
      (name) => setDirectForm((prev) => ({ ...prev, customerName: name })),
      (id) => setDirectForm((prev) => ({ ...prev, customerId: id })),
    );
  };

  const handleDirectCustomerSelect = (customerId: string) => {
    const selected = directCustomerCandidates.find((candidate) => candidate.id === customerId);
    setDirectForm((prev) => ({ ...prev, customerId, customerName: selected?.orderName || '',...(selected&&'balance' in selected?{customerMark:selected.mark,tel:selected.phone||'',payer:selected.displayName||selected.orderName}:{}) }));
  };

  const resetDirectForm = () => {
    directBuyerOrder.current='';
    setDirectForm({ ...EMPTY_RECEIPT_DIRECT_FORM });
    setDirectCustomerCandidates([]);
    setDirectSavedImagePath(null);
    setDirectUploadedImageName('');
    setPendingDirectImageSelection(null);
    resetDirectUploadState();
    setDirectInvConflict(false);
    setDirectInvConflictCount(0);
    setDirectDestination(null);
  };

  return {
    directDestinationStatus: destinationStatus(directForm.orderNo, directForm.isDeposit, directDestination),
    ocrDestinationStatus: destinationStatus(ocrOrderNo, Boolean(ocrResult?.isDeposit), ocrDestination),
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
    ocrInvConflict,
    ocrInvConflictCount,
    viewingImage,
    setViewingImage,
    handleShowUploadChange,
    handleShowDirectCreateChange,
    handleOcrCustomerMarkChange,
    handleOcrCustomerSelect,
    handleDirectCustomerMarkChange,
    handleDirectCustomerSelect,
    resetDirectForm,
  };
}
