'use client';

import { apiCall } from '@/components/workspace/shared';

const TTL_MS = 30_000;
let accountId: string | null = null;
let snapshot: { receiptNo: string; storedAt: number } | null = null;
let inflight: Promise<string | null> | null = null;
let generation = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function invalidate() {
  generation += 1;
  snapshot = null;
  inflight = null;
  notify();
}

export function setReceiptNoSuggestionAccount(userId: string | null) {
  if (accountId === userId) return;
  accountId = userId;
  invalidate();
}

export function clearReceiptNoSuggestionCache() {
  setReceiptNoSuggestionAccount(null);
}

export function subscribeToReceiptNoSuggestion(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function readReceiptNoSuggestion(userId: string): string | null {
  if (accountId !== userId || !snapshot || Date.now() - snapshot.storedAt >= TTL_MS) return null;
  return snapshot.receiptNo;
}

export function loadReceiptNoSuggestion(userId: string): Promise<string | null> {
  if (accountId !== userId) return Promise.resolve(null);
  const cached = readReceiptNoSuggestion(userId);
  if (cached) return Promise.resolve(cached);
  if (inflight) return inflight;
  const requestedGeneration = generation;
  const isCurrent = () => requestedGeneration === generation && accountId === userId;
  inflight = apiCall('receipt-generator?action=next-receipt-no', { cache: 'no-store' })
    .then((result) => {
      const receiptNo = result.data?.receiptNo;
      if (!isCurrent() || typeof receiptNo !== 'string' || !receiptNo) return null;
      snapshot = { receiptNo, storedAt: Date.now() };
      notify();
      return receiptNo;
    })
    .catch(() => null)
    .finally(() => {
      if (isCurrent()) inflight = null;
    });
  return inflight;
}

export function invalidateReceiptNoSuggestion(userId: string) {
  if (accountId === userId) invalidate();
}
