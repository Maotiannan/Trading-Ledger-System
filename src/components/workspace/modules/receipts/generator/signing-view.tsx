'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { openVault, vaultIdentity, type SigningVault } from './signing-vault';
import { draftKey, loadSigningDraft, reconcileTicket, type SigningDraft, type SigningTicket, type Side } from './signing-draft';
import { Button } from '@/components/ui/button';
import { ReceiptCanvas, type ReceiptCanvasHandle } from './receipt-canvas';
import { SignaturePad } from './signature-pad';
import { MobileOrientationHint } from './mobile-orientation-hint';
import { apiCall, apiUploadCall, getErrorMessage } from '@/components/workspace/api/client';
import { dataUrlToBlob } from './data-url';

type SigningViewProps = {
  sessionId: string;
  tx: (zh: string, en: string) => string;
};

type MobileSignatureTarget = 'receiver' | 'payer';

function isMobileViewport() {
  if (typeof window === 'undefined') return false;
  return window.matchMedia('(max-width: 768px)').matches;
}

async function requestMobileSigningFullscreen() {
  const root = document.documentElement as HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
    msRequestFullscreen?: () => Promise<void> | void;
  };
  const orientation = window.screen.orientation as ScreenOrientation & {
    lock?: (orientation: 'landscape' | 'portrait') => Promise<void>;
  };
  const requestFullscreen = root.requestFullscreen
    || root.webkitRequestFullscreen
    || root.msRequestFullscreen;

  try {
    if (requestFullscreen) {
      await requestFullscreen.call(root);
    }
  } catch {
    // Portrait signing remains valid if fullscreen is unavailable or blocked.
  }

  try {
    await orientation.lock?.('landscape');
  } catch {
    // Orientation lock is best-effort only.
  }
}

function MobileSignatureMode({
  title,
  tx,
  value,
  onChange,
  onBack,
  onClear,
  onConfirm,
  target,
}: {
  title: string;
  tx: (zh: string, en: string) => string;
  value: string | null;
  onChange: (value: string | null) => void;
  onBack: () => void;
  onClear: () => void;
  onConfirm: () => void;
  target: MobileSignatureTarget;
}) {
  const signatureAspectRatio = target === 'receiver' ? 52 / 16 : 62 / 17;
  return (
    <div className="fixed inset-0 z-50 bg-black text-white" data-testid="mobile-signature-mode">
      <div className="flex h-[100dvh] flex-col overflow-hidden bg-black">
        <div className="relative flex h-20 shrink-0 items-center justify-center px-4">
          <Button
            type="button"
            variant="outline"
            className="absolute left-4 top-4 border-white/30 bg-black/40 text-white hover:bg-white/10 hover:text-white"
            onClick={onBack}
          >
            {tx('返回', 'Back')}
          </Button>
          <div className="text-base font-semibold" data-testid="mobile-signature-mode-title">{title}</div>
          <div className="absolute right-4 top-4 flex gap-2">
            <Button
              type="button"
              variant="outline"
              className="border-white/30 bg-black/40 text-white hover:bg-white/10 hover:text-white"
              onClick={() => {
                void requestMobileSigningFullscreen();
              }}
            >
              {tx('全屏', 'Fullscreen')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="border-white/30 bg-black/40 text-white hover:bg-white/10 hover:text-white"
              onClick={onClear}
            >
              {tx('清除', 'Clear')}
            </Button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden px-3">
          <div
            data-testid="mobile-signature-surface"
            className="relative max-w-full overflow-hidden rounded-xl border border-neutral-300 bg-white shadow-[0_0_0_1px_rgba(255,255,255,0.08)]"
            style={{
              aspectRatio: `${signatureAspectRatio}`,
              height: 'min(24vh, 168px)',
              maxWidth: '100%',
            }}
          >
            <div
              data-testid="mobile-signature-watermark"
              className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center px-4 text-center text-lg font-semibold uppercase tracking-[0.28em] text-slate-200"
            >
              Signature in the highlighted area
            </div>
            <SignaturePad
              label={title}
              tx={tx}
              value={value}
              onChange={onChange}
              mobileMode
              showClearButton={false}
              hideHeader
              frameClassName="relative z-10 h-full rounded-none border-0 bg-transparent shadow-none"
              canvasClassName="h-full w-full"
            />
          </div>
        </div>

        <div className="shrink-0 bg-black px-4 pb-[max(env(safe-area-inset-bottom),1rem)] pt-3">
          <Button type="button" className="h-12 w-full text-base font-semibold" onClick={onConfirm}>
            {tx('完成', 'Complete')}
          </Button>
        </div>
      </div>
    </div>
  );
}

function MobileSignatureCard({
  title,
  status,
  actionLabel,
  onAction,
}: {
  title: string;
  status: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="font-medium">{title}</div>
          <div className="text-sm text-muted-foreground">{status}</div>
        </div>
        <Button type="button" onClick={onAction}>
          {actionLabel}
        </Button>
      </div>
    </div>
  );
}

export function SigningView({ sessionId, tx }: SigningViewProps) {
  const vault = useRef<SigningVault | null>(null);
  const draft = useRef<SigningDraft | null>(null);
  const writes = useRef<Promise<void>>(Promise.resolve());
  const busy = useRef(false);
  const [revision, refresh] = useState(0);
  const [offlineReady, setOfflineReady] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const pendingText = tx('签名已保存在本机，待联网提交。', 'Signatures saved on this device. Submit when online.');
  const uncertainText = tx('提交结果待确认：服务器可能已入账，请勿重复另开新单。', 'Submission unconfirmed. The server may have recorded this payment. Do not open another receipt.');
  const recoveryText = tx('请在签名收据恢复区核对并恢复原单。本机签名已保留。', 'Check signing receipt recovery and restore the original. Local signatures are retained.');
  const changedText = tx('票面已变更，双方须按新票面重签。', 'The receipt changed. Both parties must sign the new receipt.');

  const canvasRef = useRef<ReceiptCanvasHandle | null>(null);
  const [session, setSession] = useState<SigningTicket | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receiverSignature, setReceiverSignature] = useState<string | null>(null);
  const [payerSignature, setPayerSignature] = useState<string | null>(null);
  const [mobileMode, setMobileMode] = useState(false);
  const [activeMobileSignature, setActiveMobileSignature] = useState<MobileSignatureTarget | null>(null);
  const [mobileSignatureDraft, setMobileSignatureDraft] = useState<string | null>(null);
  const [mobileSignatureCache, setMobileSignatureCache] = useState<{ receiver: string | null; payer: string | null }>({
    receiver: null,
    payer: null,
  });

  useEffect(() => {
    setMobileMode(isMobileViewport());
    const media = window.matchMedia('(max-width: 768px)');
    const listener = (event: MediaQueryListEvent) => setMobileMode(event.matches);
    media.addEventListener?.('change', listener);
    return () => media.removeEventListener?.('change', listener);
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true); setOfflineReady(false);
    setSession(null); setReceiverSignature(null); setPayerSignature(null);
    setActiveMobileSignature(null); setMobileSignatureDraft(null);
    setMobileSignatureCache({receiver:null,payer:null}); setError(null);
    void (async () => {
      await writes.current.catch(() => undefined);
      const v = await openVault();
      const saved = await loadSigningDraft(v, sessionId);
      let next: SigningDraft;
      let notice: string | null = null;
      try {
        const result = await apiCall('receipt-generator?action=session&sessionId=' + encodeURIComponent(sessionId), {cache:'no-store'});
        if (result.data?.operatorId !== v.owner || result.data?.id !== sessionId) throw new Error('Account or receipt changed.');
        next = reconcileTicket(result.data, saved);
        if (saved && saved.ticket.ticketDigest !== next.ticket.ticketDigest) notice = changedText;
        if (next.ticket.status === 'FINALIZED') {
          if (saved && next.receiver && next.payer) v.remove(draftKey(next.ticket));
        } else if (active) await v.put(draftKey(next.ticket), next);
      } catch (e) {
        if ((e as {status?:number}).status === 404) throw new Error(recoveryText);
        if (!(e instanceof TypeError) || !saved) throw e;
        next = saved;
        notice = saved.uncertain ? uncertainText : pendingText;
      }
      v.assertOwner(); if (!active) return;
      vault.current = v; draft.current = next;
      setLoading(false); setSession(next.ticket); setUncertain(next.uncertain);
      setReceiverSignature(next.receiver?.image || null); setPayerSignature(next.payer?.image || null);
      setError(notice || (next.uncertain && next.ticket.canFinalize ? uncertainText : null));
      if ('serviceWorker' in navigator) {
        try {
          await navigator.serviceWorker.register('/receipt-generator/sw.js', {scope:'/receipt-generator/'});
          await navigator.serviceWorker.ready;
          if (active) setOfflineReady(true);
        } catch { if (active) setError(tx('离线页面未就绪，请保持联网。','Offline reopening unavailable. Stay online.')); }
      }
    })().catch(e => { if (active) { setLoading(false); setError(getErrorMessage(e, 'Signing session unavailable.')); } });
    const check = () => {
      if (vault.current && vaultIdentity()?.owner !== vault.current.owner) {
        active = false; vault.current = null; draft.current = null; setSession(null); setActiveMobileSignature(null);
        setReceiverSignature(null); setPayerSignature(null); setMobileSignatureDraft(null);
        setMobileSignatureCache({receiver:null,payer:null}); setError('Account changed. Sign in again.');
      }
    };
    const id = window.setInterval(check, 300);
    window.addEventListener('focus', check); window.addEventListener('pageshow', check);
    return () => { active = false; window.clearInterval(id); window.removeEventListener('focus', check); window.removeEventListener('pageshow', check); };
  }, [sessionId, tx, revision, changedText, pendingText, uncertainText, recoveryText]);

  async function switchBuyer(id:string){
    const v=vault.current;
    if(!v||!session||submitting||uncertain)return;
    if(!navigator.onLine){setError(tx('离线时不能更换付款客户','Connect before changing buyer'));return}
    if((payerSignature||receiverSignature)&&!confirm(tx('更换付款客户将清空两方签名，继续？','Clear both signatures and change buyer?')))return;
    busy.current=true;
    setSubmitting(true);
    try{
     await writes.current;v.assertOwner();
     const {data}=await apiCall('receipt-generator',{method:'POST',body:JSON.stringify({action:'change-buyer',sessionId,buyerId:id,ticketDigest:session.ticketDigest})});
     v.assertOwner();
     if(data?.buyerId!==id||data?.operatorId!==v.owner||data?.id!==sessionId||data?.receiptId!==session.receiptId)throw Error('Ticket changed');
     const next=reconcileTicket(data,null);
     setReceiverSignature(null);setPayerSignature(null);setMobileSignatureCache({receiver:null,payer:null});
     draft.current=next;setSession(data);setError(null);await v.put(draftKey(data),next);
    }catch(e){setError(getErrorMessage(e,tx('请重新打开收据','Reopen this receipt')))}
    finally{busy.current=false;setSubmitting(false)}
  }
  const persistSignature = (side: Side, value: string | null) => {
    const v = vault.current; const d = draft.current;
    if (!v || !d || !d.ticket.canFinalize || busy.current) return;
    const next = { ...d, [side]: value ? { digest: d.ticket.ticketDigest, image: value } : null };
    draft.current = next;
    const save = writes.current.catch(() => undefined).then(() => v.put(draftKey(next.ticket), next));
    writes.current = save;
    void save.then(() => {
      v.assertOwner();
      (side === 'payer' ? setPayerSignature : setReceiverSignature)(value);
      if (!navigator.onLine) setError(next.uncertain ? uncertainText : pendingText);
    }).catch(e => setError(getErrorMessage(e, 'Signature not saved. Free storage and retry.')));
  };

  const title = useMemo(() => session?.layout?.receiptNo || 'PENDING', [session]);

  const openMobileSignature = (target: MobileSignatureTarget) => {
    setActiveMobileSignature(target);
    setMobileSignatureDraft(
      target === 'receiver'
        ? (mobileSignatureCache.receiver ?? receiverSignature)
        : (mobileSignatureCache.payer ?? payerSignature),
    );
  };

  const closeMobileSignature = () => {
    setActiveMobileSignature(null);
    setMobileSignatureDraft(null);
  };

  const confirmMobileSignature = async () => {
    if (activeMobileSignature === 'receiver') {
      persistSignature('receiver', mobileSignatureDraft);
      setMobileSignatureCache((current) => ({ ...current, receiver: mobileSignatureDraft }));
    }
    if (activeMobileSignature === 'payer') {
      persistSignature('payer', mobileSignatureDraft);
      setMobileSignatureCache((current) => ({ ...current, payer: mobileSignatureDraft }));
    }
    try { await writes.current; closeMobileSignature(); } catch { /* Keep the pad open so the user can retry. */ }
  };

  const activeMobileTitle = activeMobileSignature === 'receiver'
    ? tx('收款方签名', 'Receiver signature')
    : tx('付款方签名', 'Payer signature');

  const finalize = async () => {
    const v = vault.current; const d = draft.current;
    if (!session || !d || !v || busy.current) return;
    if (!receiverSignature || !payerSignature) {
      setError(tx('请先完成两段签名', 'Please complete both signatures first.'));
      return;
    }
    busy.current = true;
    let dispatched = false;
    setSubmitting(true);
    setError(null);
    try {
      await writes.current;
      v.assertOwner();
      if (receiverSignature !== d.receiver?.image || payerSignature !== d.payer?.image) throw new Error('Finish saving both signatures first.');
      if (!navigator.onLine) { setError(d.uncertain ? uncertainText : pendingText); return; }
      const blob = await canvasRef.current?.exportBlob();
      if (!blob) {
        throw new Error(tx('收据图片生成失败', 'Failed to render receipt image.'));
      }

      const formData = new FormData();
      formData.append('action', 'finalize');
      formData.append('sessionId', sessionId);
      formData.append('receiptId', session.receiptId);
      formData.append('receiverDigest', d.receiver?.digest || '');
      formData.append('payerDigest', d.payer?.digest || '');
      formData.append('receiptImage', new File([blob], `${session.layout.receiptNo}.png`, { type: 'image/png' }));

      const receiverBlob = dataUrlToBlob(receiverSignature);
      const payerBlob = dataUrlToBlob(payerSignature);
      formData.append('receiverSignature', new File([receiverBlob], `${session.layout.receiptNo}-receiver.png`, { type: 'image/png' }));
      formData.append('payerSignature', new File([payerBlob], `${session.layout.receiptNo}-payer.png`, { type: 'image/png' }));

      d.uncertain = true;
      await v.put(draftKey(session), d);
      v.assertOwner(); dispatched = true;
      const result = await apiUploadCall('receipt-generator', formData, {
        method: 'POST',
        idleTimeoutMs: 15_000,
        hardTimeoutMs: 120_000,
      });
      if (!result.success) {
        throw result;
      }

      if (result.data?.receiptId !== session.receiptId || result.data?.sessionId !== sessionId || !result.data?.imageUrl) throw new Error('Result identity mismatch.');
      v.assertOwner(); v.remove(draftKey(session));
      setUncertain(false); setSession({ ...session, status: 'FINALIZED', canFinalize: false, finalImageUrl: result.data.imageUrl });
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel('receipt-generator-events');
        channel.postMessage({
          type: 'receipt-generator-finalized',
          receiptId: session.receiptId,
          sessionId,
        });
        channel.close();
      }

      if (window.opener && typeof window.opener.postMessage === 'function') {
        window.opener.postMessage({
          type: 'receipt-generator-finalized',
          receiptId: session.receiptId,
          sessionId,
        }, window.location.origin);
      }

      // Wait for the official file before closing the popup. In particular, a
      // slow NAS download must not be aborted or look like an unconfirmed payment.
      try {
        const file = await fetch('/api/upload-image?' + new URLSearchParams({path:result.data.imageUrl}), {cache:'no-store'});
        if (!file.ok || !file.headers.get('Content-Type')?.startsWith('image/')) throw new Error('Receipt file unavailable');
        const contents = await file.blob();
        v.assertOwner();
        const href = URL.createObjectURL(contents);
        const link = document.createElement('a');
        link.href = href; link.download = session.receiptNo + '.png'; link.click();
        window.setTimeout(() => URL.revokeObjectURL(href), 30000);
      } catch {
        setError(tx('已入账，图片下载未完成。请点击下载已入账收据。', 'Payment recorded. Use Download recorded receipt to retry the download.'));
        return;
      }

      if (window.opener) {
        window.setTimeout(() => window.close(), 400);
      } else {
        window.setTimeout(() => window.location.replace('/receipts'), 400);
      }
    } catch (cause) {
      const detail = (cause as {detail?: {reason?: string}}).detail;
      if (detail?.reason === 'TICKET_CHANGED') { refresh(n => n+1); setError(changedText); }
      else if (detail?.reason === 'ORIGINAL_UNAVAILABLE') setError(recoveryText);
      else if (dispatched) { setUncertain(true); setError(uncertainText); }
      else setError(getErrorMessage(cause, 'Failed to submit.'));

    } finally {
      busy.current = false; setSubmitting(false);
    }
  };

  if (loading) {
    return <div className="min-h-screen flex items-center justify-center text-sm text-muted-foreground">{tx('签名会话加载中...', 'Loading signing session...')}</div>;
  }

  if (!session) {
    return <div className="min-h-screen flex items-center justify-center text-sm text-red-600">{error || tx('签名会话不存在', 'Signing session not found.')} <Button onClick={() => refresh(n => n+1)}>{tx('重新查询','Check again')}</Button></div>;
  }

  return (
    <div className="min-h-screen bg-slate-100">
      <div className="mx-auto flex min-h-screen max-w-7xl flex-col gap-4 p-4 md:p-6">
        <div className="rounded-xl bg-white p-4 shadow-sm">
          <div className="text-lg font-semibold">{tx('签名收据', 'Signed Receipt')}</div>
          <div className="text-sm text-muted-foreground">
            {title} / {session.layout.orderNo}
          </div>
        </div>

        {offlineReady && <small data-testid="offline-ready">{tx('本机可离线重开此票', 'Ready to reopen this receipt offline')}</small>}
        {session.status === 'FINALIZED' && session.finalImageUrl && <a download={session.receiptNo + '.png'} href={'/api/upload-image?' + new URLSearchParams({path:session.finalImageUrl,download:'1'})}>{tx('下载已入账收据', 'Download recorded receipt')}</a>}
        <MobileOrientationHint tx={tx} visible={mobileMode} />

        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
        )}

        <div
          className={
            mobileMode
              ? 'grid grid-cols-1 items-start gap-4'
              : 'grid items-start justify-center gap-4 xl:grid-cols-[minmax(0,720px)_minmax(380px,430px)]'
          }
        >
          <ReceiptCanvas
            ref={canvasRef}
            layout={session.layout}
            receiverSignature={receiverSignature}
            payerSignature={payerSignature}
            className={mobileMode ? 'order-2' : 'order-1 w-full max-w-[720px]'}
          />

          <div className={`space-y-4 self-start ${mobileMode ? 'order-1' : 'order-2 w-full max-w-[430px]'}`}>
            {!!session.buyers?.length&&session.canFinalize&&<label className="block rounded-lg bg-white p-2 text-sm">{tx('付款方签名 · 客户','Payer signature · Buyer')}
              <select className="min-h-11 w-full rounded border" disabled={submitting||uncertain} value={session.buyerId} onChange={e=>void switchBuyer(e.target.value)}>
               {session.buyers.map(c=><option key={c.id} value={c.id}>{c.mark} · ${c.balance}{c.pending&&tx(' · 转移审批中',' · Pending approval')}</option>)}
              </select>
              <Button variant="outline" disabled={submitting||uncertain} onClick={()=>void switchBuyer(session.buyerId||'')}>{tx('更新付款信息并重签','Refresh buyer and re-sign')}</Button>
            </label>}
            {mobileMode ? (
              <>
                <MobileSignatureCard
                  title={tx('收款方签名', 'Receiver signature')}
                  status={receiverSignature ? tx('已签名', 'Signed') : tx('未签名', 'Not signed')}
                  actionLabel={receiverSignature ? tx('重新签名', 'Edit signature') : tx('开始收款方签名', 'Start receiver signature')}
                  onAction={() => openMobileSignature('receiver')}
                />
                <MobileSignatureCard
                  title={tx('付款方签名', 'Payer signature')}
                  status={payerSignature ? tx('已签名', 'Signed') : tx('未签名', 'Not signed')}
                  actionLabel={payerSignature ? tx('重新签名', 'Edit signature') : tx('开始付款方签名', 'Start payer signature')}
                  onAction={() => openMobileSignature('payer')}
                />
              </>
            ) : (
              <>
                <div className="rounded-xl bg-white p-4 shadow-sm" data-testid="receiver-signature-pad">
                  <SignaturePad
                    label={tx('收款方签名 / Reçu par', 'Receiver signature')}
                    tx={tx}
                    value={receiverSignature}
                    onChange={v => persistSignature('receiver', v)}
                    mobileMode={mobileMode}
                  />
                </div>
                <div className="rounded-xl bg-white p-4 shadow-sm" data-testid="payer-signature-pad">
                  <SignaturePad
                    label={tx('付款方签名 / Signature du payeur', 'Payer signature')}
                    tx={tx}
                    value={payerSignature}
                    onChange={v => persistSignature('payer', v)}
                    mobileMode={mobileMode}
                  />
                </div>
              </>
            )}

            <div className="rounded-xl bg-white p-4 shadow-sm">
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="outline"
                  onClick={() => {
                    if (window.opener) {
                      window.close();
                      return;
                    }
                    window.location.replace('/receipts');
                  }}
                >
                  {tx('返回', 'Back')}
                </Button>
                <Button onClick={finalize} disabled={submitting || !session.canFinalize}>
                  {submitting ? tx('生成中...', 'Generating...') : uncertain ? tx('确认结果或重试','Check result or retry') : tx('确认并生成收据', 'Confirm and generate receipt')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {mobileMode && activeMobileSignature ? (
        <MobileSignatureMode
          title={activeMobileTitle}
          tx={tx}
          value={mobileSignatureDraft}
          target={activeMobileSignature}
          onChange={(value) => {
            setMobileSignatureDraft(value);
            if (activeMobileSignature) {
              setMobileSignatureCache((current) => ({ ...current, [activeMobileSignature]: value }));
            }
          }}
          onBack={closeMobileSignature}
          onClear={() => {
            setMobileSignatureDraft(null);
            if (activeMobileSignature) {
              setMobileSignatureCache((current) => ({ ...current, [activeMobileSignature]: null }));
            }
          }}
          onConfirm={confirmMobileSignature}
        />
      ) : null}
    </div>
  );
}
