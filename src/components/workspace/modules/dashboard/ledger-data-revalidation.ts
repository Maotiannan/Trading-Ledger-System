'use client';

import { clearDashboardSummaryCache } from './dashboard-summary-cache';
import { clearCustomerHistoryCache } from './customer-history-cache';

let revision = 0;
const listeners = new Set<() => void>();
const inflight = new Map<string, Promise<unknown>>();

export const ledgerDataRevision = () => revision;

export function subscribeLedgerData(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function invalidateLedgerData() {
  revision += 1;
  clearDashboardSummaryCache();
  clearCustomerHistoryCache();
  for (const listener of listeners) listener();
}

export function revalidateLedgerData<T>(key: string, request: () => Promise<T>): Promise<T> {
  const requestKey = revision + ':' + key;
  const active = inflight.get(requestKey);
  if (active) return active as Promise<T>;
  const operation = request().finally(() => { inflight.delete(requestKey); });
  inflight.set(requestKey, operation);
  return operation;
}

const writes: Record<string, readonly string[]> = {
  settings: ['settlement-save'],
  invoice: ['import-rows', 'import-excel', 'addOrder', 'updateOrder', 'deleteOrder', 'transferBalance', 'updateInvoiceDates', 'rematch-apply', 'rematch', 'renameInvoice', 'assignBranchAdmin'],
  receipt: ['direct-create', 'confirm', 'update', 'mark-received', 'delete', 'reverse-transfer'],
  detail: ['direct-create', 'confirm', 'update', 'mark-received', 'delete'],
  swift: ['direct-create', 'confirm', 'update', 'mark-received', 'delete'],
  'receipt-generator': ['create-session', 'finalize'],
  deletion: ['approve'],
  recovery: [],
};

export function invalidateAfterLedgerWrite(endpoint: string, method: string, body: BodyInit | null | undefined, result: unknown) {
  const resource = endpoint.split('?')[0];
  const verb = method.toUpperCase();
  if (verb === 'GET' || verb === 'HEAD' || !result || typeof result !== 'object' || !('success' in result) || result.success !== true) return;
  if (!Object.hasOwn(writes, resource) && resource !== 'prepayment-transfers') return;

  let action: unknown;
  let decision: unknown;
  if (typeof body === 'string') {
    try { ({ action, decision } = JSON.parse(body) ?? {}); } catch { return; }
  } else if (typeof FormData !== 'undefined' && body instanceof FormData) {
    action = body.get('action');
    decision = body.get('decision');
  }
  if ((typeof action === 'string' && writes[resource]?.includes(action)) ||
      (action === 'review-edit' && decision === 'approve' && ['receipt', 'detail', 'swift'].includes(resource)) ||
      (resource === 'invoice' && (verb === 'DELETE' || (verb === 'POST' && !action))) ||
      (resource === 'detail' && verb === 'DELETE') ||
      (resource === 'prepayment-transfers' && (verb === 'POST' || verb === 'DELETE')) ||
      (resource === 'recovery' && verb === 'POST')) invalidateLedgerData();
}
