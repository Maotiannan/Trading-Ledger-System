'use client';

import { useRequestText } from '@/components/workspace/hooks/use-request-text';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { apiCall, getErrorMessage } from '@/components/workspace/shared';
import {
  RECEIPT_GENERATOR_FRAIS_STATUSES,
  RECEIPT_GENERATOR_PAYMENT_MODES,
  RECEIPT_GENERATOR_RECEIVED_BY,
  normalizeReceiptGeneratorPaymentType,
  type ReceiptGeneratorFraisStatus,
  type ReceiptGeneratorPaymentMode,
  type ReceiptGeneratorPaymentType,
  type ReceiptGeneratorReceivedBy,
} from '@/lib/receipt-generator-layout';

import { openVault } from '../generator/signing-vault';
import {
  invalidateReceiptNoSuggestion,
  loadReceiptNoSuggestion,
  readReceiptNoSuggestion,
  setReceiptNoSuggestionAccount,
  subscribeToReceiptNoSuggestion,
} from '../receipt-no-suggestion-cache';
type Opening = { buyerId?:string; operatorId: string; operationId: string; action: 'create-session'; orderNo: string; usdAmount: number;
  paymentMode: ReceiptGeneratorPaymentMode; fraisStatus: ReceiptGeneratorFraisStatus; paymentType: ReceiptGeneratorPaymentType; receivedBy: ReceiptGeneratorReceivedBy };
type ReceiptGeneratorContext = {
 buyers?:(import('@/lib/relocation/collection').Buyer & {quote?:import('@/lib/settlement/quote').SigningQuote})[];
  orderNo: string;
  invNo: string | null;
  customer: {
    id: string;
    mark: string;
    companyName?: string | null;
    name: string;
    phone: string | null;
    city: string | null;
  } | null;
  balanceBefore: number | null;
  suggestedPaymentType?: ReceiptGeneratorPaymentType | null;
  preview?: {
    balanceAfter: number | null;
    roundingAdjustment?: number;
  } | null;
} | null;

type ReceiptGeneratorText = (zh: string, en: string) => string;

function isMobileBrowser(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia('(max-width: 768px)').matches) return true;
  const ua = navigator.userAgent.toLowerCase();
  return /iphone|ipad|android|mobile/.test(ua);
}

function openSigningTarget(path: string): { mode: 'popup' | 'redirect'; popupOpened: boolean } {
  if (typeof window === 'undefined') {
    return { mode: 'redirect', popupOpened: false };
  }

  if (isMobileBrowser()) {
    window.location.href = path;
    return { mode: 'redirect', popupOpened: false };
  }

  const popup = window.open(path, 'receipt-generator-signing', 'width=1440,height=980,resizable=yes,scrollbars=yes');
  return { mode: 'popup', popupOpened: Boolean(popup) };
}

export function useReceiptGenerator(params: {
  tx: ReceiptGeneratorText;
  loadReceipts: () => Promise<void>;
  setError: (value: string | null) => void;
  userId?: string | null;
  canUseReceiptGenerator?: boolean;
  openSigningTargetImpl?: (path: string) => { mode: 'popup' | 'redirect'; popupOpened: boolean };
}) {
  const { tx, loadReceipts, setError, userId, canUseReceiptGenerator, openSigningTargetImpl = openSigningTarget } = params;
  const suggestionAccount = canUseReceiptGenerator ? userId ?? null : null;
  const getSuggestion = useCallback(() => suggestionAccount ? readReceiptNoSuggestion(suggestionAccount) : null, [suggestionAccount]);
  const receiptNoSuggestion = useSyncExternalStore(subscribeToReceiptNoSuggestion, getSuggestion, () => null);
  const [showGeneratorLaunch, setShowGeneratorLaunch] = useState(false);
  const [generatorOrderNo, setGeneratorOrderNo] = useState('');
  const [generatorUsdAmount, setGeneratorUsdAmount] = useState('');
  const generatorReceiptNo = showGeneratorLaunch ? receiptNoSuggestion ?? '' : '';
  const [generatorPaymentMode, setGeneratorPaymentMode] = useState<ReceiptGeneratorPaymentMode>(RECEIPT_GENERATOR_PAYMENT_MODES[0]);
  const [generatorFraisStatus, setGeneratorFraisStatus] = useState<ReceiptGeneratorFraisStatus>(RECEIPT_GENERATOR_FRAIS_STATUSES[0]);
  const [generatorPaymentType, setGeneratorPaymentType] = useState<ReceiptGeneratorPaymentType>('Standard');
  const [generatorReceivedBy, setGeneratorReceivedBy] = useState<ReceiptGeneratorReceivedBy>(RECEIPT_GENERATOR_RECEIVED_BY);
  const [buyerId,setBuyerId]=useState('');
  const currentBuyer=useRef('');
  const [generatorContext, setGeneratorContext] = useState<ReceiptGeneratorContext>(null);
  const [generatorContextLoading, setGeneratorContextLoading] = useState(false);
  const [generatorCreating, setGeneratorCreating] = useState(false);
  const [generatorError, setGeneratorError] = useState<string | null>(null);
  const [previousOpening, setPreviousOpening] = useState<Opening | null>(null);
  const openingBusy = useRef(false);
  useEffect(() => {
    let active = true;
    if (showGeneratorLaunch) void openVault().then(v => v.get<Opening>('opening')).then(o => {
      if (active) setPreviousOpening(o);
    }).catch(e => { if (active) setGeneratorError(getErrorMessage(e, 'Local draft unavailable')); });
    return () => { active = false; };
  }, [showGeneratorLaunch]);

  const newOpening = async () => {
    if (openingBusy.current) return;
    try { const v = await openVault(); v.remove('opening'); setPreviousOpening(null); setGeneratorError(null); }
    catch (e) { setGeneratorError(getErrorMessage(e, 'Local draft unavailable')); }
  };
  const lastLookupToken = useRef(0);
  const generatorPaymentTypeTouched = useRef(false);

  const channel = useMemo(() => {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null;
    return new BroadcastChannel('receipt-generator-events');
  }, []);

  useEffect(() => {
    if (!channel) return undefined;
    const listener = async (event: MessageEvent) => {
      if (event.data?.type === 'receipt-generator-finalized') {
        await loadReceipts();
      }
    };
    channel.addEventListener('message', listener);
    return () => {
      channel.removeEventListener('message', listener);
      channel.close();
    };
  }, [channel, loadReceipts]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const listener = async (event: MessageEvent) => {
      if (event.data?.type === 'receipt-generator-finalized') {
        await loadReceipts();
      }
    };
    window.addEventListener('message', listener);
    return () => window.removeEventListener('message', listener);
  }, [loadReceipts]);

  useEffect(() => {
    setReceiptNoSuggestionAccount(suggestionAccount);
    if (suggestionAccount) void loadReceiptNoSuggestion(suggestionAccount);
  }, [suggestionAccount]);

  useEffect(() => {
    if (showGeneratorLaunch && suggestionAccount) void loadReceiptNoSuggestion(suggestionAccount);
  }, [showGeneratorLaunch, suggestionAccount]);

  const onReceiptCreated = useCallback((prefetch = true) => {
    if (!suggestionAccount) return;
    invalidateReceiptNoSuggestion(suggestionAccount);
    if (prefetch) void loadReceiptNoSuggestion(suggestionAccount);
  }, [suggestionAccount]);

  const requestText = useRequestText(tx);
  useEffect(() => {
    const orderNo = generatorOrderNo.trim();
    const usdAmount = generatorUsdAmount.trim();
    if (!showGeneratorLaunch || !orderNo) {
      setGeneratorContext(null);
      setGeneratorContextLoading(false);
      return;
    }

    const token = Date.now();
    lastLookupToken.current = token;
    setGeneratorContextLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          action: 'order-context',
          orderNo,
        });
        if (usdAmount) params.set('usdAmount', usdAmount);
        const result = await apiCall(`receipt-generator?${params.toString()}`);
        if (lastLookupToken.current !== token) return;
        const context = result.data || null;
        const suggestedOrderNo = typeof context?.orderNo === 'string' ? context.orderNo.trim() : '';
        if (suggestedOrderNo && suggestedOrderNo !== orderNo) {
          setGeneratorOrderNo((prev) => (prev.trim() === orderNo ? suggestedOrderNo : prev));
        }
        const quote=(context as ReceiptGeneratorContext)?.buyers?.find(c=>c.id===currentBuyer.current)?.quote;
        const suggestion=quote?.suggestedPaymentType ?? context?.suggestedPaymentType;
        if (suggestion && (!generatorPaymentTypeTouched.current || quote || typeof context?.preview?.roundingAdjustment==='number')) {
          const preserveDeposit = generatorPaymentTypeTouched.current;
          setGeneratorPaymentType(previous => preserveDeposit && previous === 'Deposit' ? previous : normalizeReceiptGeneratorPaymentType(suggestion));
        }
        setGeneratorContext(context);
        setGeneratorError(null);
      } catch (error) {
        if (lastLookupToken.current !== token) return;
        setGeneratorContext(null);
        setGeneratorError(getErrorMessage(error, requestText('订单匹配失败，请检查订单号', 'Order lookup failed. Check the order number.')));
      } finally {
        if (lastLookupToken.current === token) {
          setGeneratorContextLoading(false);
        }
      }
    }, 250);

    return () => window.clearTimeout(timer);
  }, [generatorOrderNo, generatorUsdAmount, showGeneratorLaunch, requestText]);

  const resetGeneratorState = useCallback(() => {
    setShowGeneratorLaunch(false);
    currentBuyer.current='';setBuyerId('');setGeneratorOrderNo('');
    setGeneratorUsdAmount('');
    setGeneratorPaymentMode(RECEIPT_GENERATOR_PAYMENT_MODES[0]);
    setGeneratorFraisStatus(RECEIPT_GENERATOR_FRAIS_STATUSES[0]);
    setGeneratorPaymentType('Standard');
    generatorPaymentTypeTouched.current = false;
    setGeneratorReceivedBy(RECEIPT_GENERATOR_RECEIVED_BY);
    setGeneratorContext(null);
    setGeneratorContextLoading(false);
    setGeneratorCreating(false);
    setGeneratorError(null);
  }, []);

  const updateGeneratorOrderNo = useCallback((value: string) => {
    generatorPaymentTypeTouched.current = false;
    currentBuyer.current='';setBuyerId('');setGeneratorContext(null);setGeneratorOrderNo(value);
  }, []);

  const updateGeneratorUsdAmount = useCallback((value: string) => {
    generatorPaymentTypeTouched.current = false;
    setGeneratorUsdAmount(value);
  }, []);

  const updateGeneratorPaymentType = useCallback((value: ReceiptGeneratorPaymentType) => {
    generatorPaymentTypeTouched.current = true;
    setGeneratorPaymentType(value);
  }, []);

  const createGeneratorSession = useCallback(async () => {
    if (openingBusy.current) return;
    if (!previousOpening && !generatorOrderNo.trim()) {
      setGeneratorError(tx('ORDER NO 不能为空', 'ORDER NO is required.'));
      return;
    }
    if (!previousOpening && !generatorUsdAmount.trim()) {
      setGeneratorError(tx('收款金额不能为空', 'USD amount is required.'));
      return;
    }
    const buyers=generatorContext?.buyers||[];
    const selected=buyers.length===1?buyers[0]:buyers.find(b=>b.id===buyerId);
    if(!previousOpening&&buyers.length&&!selected){
      setGeneratorError(tx('请选择付款客户','Choose the paying customer'));return;
    }
    openingBusy.current = true;
    setGeneratorCreating(true);
    setGeneratorError(null);
    setError(null);
    try {
      const vault = await openVault();
      const prepare = async () => {
        const saved = await vault.get<Opening>('opening');
        if (saved) return saved;
        const opening: Opening = { operatorId:vault.owner, operationId: crypto.randomUUID(), action: 'create-session',...(selected?{buyerId:selected.id}:{}),
          orderNo: generatorContext?.orderNo?.trim() || generatorOrderNo.trim(), usdAmount: Number(generatorUsdAmount),
          paymentMode: generatorPaymentMode, fraisStatus: generatorFraisStatus, paymentType: generatorPaymentType, receivedBy: generatorReceivedBy };
        await vault.put('opening', opening);
        return opening;
      };
      const opening = navigator.locks ? await navigator.locks.request('ledger-opening:' + vault.owner, prepare) : await prepare();
      setPreviousOpening(opening);
      vault.assertOwner();
      const result = await apiCall('receipt-generator', { method: 'POST', body: JSON.stringify(opening) });
      vault.assertOwner();
      onReceiptCreated(false);
      const signingPath = result.data?.signingPath;
      if (!signingPath || typeof signingPath !== 'string') {
        throw new Error(tx('签名页面路径缺失', 'Signing path missing.'));
      }
      const opened = openSigningTargetImpl(signingPath);
      if (opened.mode === 'redirect') {
        return;
      }
      if (suggestionAccount) void loadReceiptNoSuggestion(suggestionAccount);
      if (opened.mode === 'popup' && !opened.popupOpened) {
        setGeneratorError(tx('浏览器拦截了签名窗口，请允许弹窗后重试。收据记录已创建，可在列表中继续签名。', 'Popup was blocked. Allow popups and retry. The receipt record has been created and can be resumed from the list.'));
      } else {
        resetGeneratorState();
      }
      await loadReceipts();
    } catch (error) {
      setGeneratorError(getErrorMessage(error, tx('创建签名收据失败，请重试', 'Failed to create signed receipt. Please retry.')));
    } finally {
      openingBusy.current = false;
      setGeneratorCreating(false);
    }
  }, [buyerId,previousOpening, generatorContext, generatorFraisStatus, generatorOrderNo, generatorPaymentMode, generatorPaymentType, generatorReceivedBy, generatorUsdAmount, loadReceipts, onReceiptCreated, openSigningTargetImpl, resetGeneratorState, setError, suggestionAccount, tx]);

  const resumeGeneratorSession = useCallback(async (receiptId: string) => {
    try {
      const result = await apiCall(`receipt-generator?action=resume-by-receipt&receiptId=${encodeURIComponent(receiptId)}`);
      const sessionId = result.data?.id;
      if (!sessionId || typeof sessionId !== 'string') {
        throw new Error(tx('签名会话不存在', 'Signing session not found.'));
      }
      const path = `/receipt-generator/${sessionId}`;
      const opened = openSigningTargetImpl(path);
      if (opened.mode === 'redirect') {
        return;
      }
      if (opened.mode === 'popup' && !opened.popupOpened) {
        setError(tx('浏览器拦截了签名窗口，请允许弹窗后重试。', 'Popup was blocked. Allow popups and retry.'));
      }
    } catch (error) {
      setError(getErrorMessage(error, tx('无法继续签名，请重试', 'Unable to resume signing. Please retry.')));
    }
  }, [openSigningTargetImpl, setError, tx]);

  return {
    previousOpening, newOpening,buyerId,setBuyerId:(id:string)=>{
      currentBuyer.current=id;
      setBuyerId(id);
      generatorPaymentTypeTouched.current=false;
      const suggestion=generatorContext?.buyers?.find(b=>b.id===id)?.quote?.suggestedPaymentType;
      if(suggestion)setGeneratorPaymentType(suggestion);
    },
    showGeneratorLaunch,
    setShowGeneratorLaunch,
    generatorOrderNo,
    setGeneratorOrderNo: updateGeneratorOrderNo,
    generatorUsdAmount,
    setGeneratorUsdAmount: updateGeneratorUsdAmount,
    generatorReceiptNo,
    onReceiptCreated,
    generatorPaymentMode,
    setGeneratorPaymentMode,
    generatorFraisStatus,
    setGeneratorFraisStatus,
    generatorPaymentType,
    setGeneratorPaymentType: updateGeneratorPaymentType,
    generatorReceivedBy,
    setGeneratorReceivedBy,
    generatorContext,
    generatorContextLoading,
    generatorCreating,
    generatorError,
    resetGeneratorState,
    createGeneratorSession,
    resumeGeneratorSession,
  };
}
