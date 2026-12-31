import type { ReceiptGeneratorSession, Receipt } from '@prisma/client';
import { createHash } from 'node:crypto';
import { buildReceiptGeneratorLayout, normalizeReceiptGeneratorFraisStatus, normalizeReceiptGeneratorPaymentMode,
  normalizeReceiptGeneratorPaymentType, normalizeReceiptGeneratorReceivedBy, type ReceiptGeneratorLayoutData } from './receipt-generator-layout';

type TicketSession = ReceiptGeneratorSession & { receipt?: Partial<Receipt> | null };
export function ticketDigest(ticket: { buyerRevision?: string; operatorId: string; id: string; receiptId: string | null; customerId: string | null; orderId?: string | null; layout: ReceiptGeneratorLayoutData }) {
  const fields = Object.entries(ticket.layout).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(['ticket/v1', ticket.operatorId, ticket.id, ticket.receiptId, ticket.customerId, ticket.orderId, fields, ...(ticket.buyerRevision ? [ticket.buyerRevision] : [])])).digest('hex');
}

export function mapSessionForClient(session: TicketSession, operatorId = session.createdBy) {
  const receipt = session.receipt;
  const snapshot = session.layoutSnapshot && typeof session.layoutSnapshot === 'object'
    ? session.layoutSnapshot as Record<string, unknown>
    : null;
  const origin = snapshot?.transferOrigin as { reference?: unknown } | undefined;
  const transferOrigin = typeof origin?.reference === 'string' ? { reference: origin.reference } : undefined;
  const layout = buildReceiptGeneratorLayout({
    receiptNo: receipt?.receiptNo ?? session.receiptNo,
    orderNo: receipt?.orderNo ?? session.orderNo,
    invNo: receipt?.invNo === undefined ? session.invNo : receipt.invNo,
    customerMark: receipt?.customerMark ?? session.customerMark,
    customerCompanyName: typeof snapshot?.customerCompanyName === 'string' ? snapshot.customerCompanyName : null,
    customerName: receipt?.customerName ?? session.customerName,
    clientNameOverride: receipt?.payer ?? (typeof snapshot?.clientName === 'string' ? snapshot.clientName : null),
    clientTel: receipt?.tel === undefined ? session.clientTel : receipt.tel,
    usdAmount: Number(receipt?.usd ?? session.usd),
    centPrecision: snapshot?.centPrecision===true,
    roundingAdjustment: typeof snapshot?.roundingAdjustment === 'number' ? snapshot.roundingAdjustment : undefined,
    projectedBalanceAfter: typeof snapshot?.balanceAfter === 'number' ? snapshot.balanceAfter : undefined,
    balanceBefore: session.balanceBefore === null ? null : Number(session.balanceBefore),
    paymentMode: normalizeReceiptGeneratorPaymentMode(snapshot?.paymentMode),
    fraisStatus: normalizeReceiptGeneratorFraisStatus(snapshot?.fraisStatus),
    paymentType: normalizeReceiptGeneratorPaymentType(snapshot?.paymentType),
    receivedBy: transferOrigin && typeof snapshot?.receivedBy === 'string'
      ? snapshot.receivedBy : normalizeReceiptGeneratorReceivedBy(snapshot?.receivedBy),
    generatedAt: receipt?.date ?? session.createdAt,
    dateText: !receipt?.date && typeof snapshot?.dateText === 'string' ? snapshot.dateText : null,
    transferOrigin,
  });

  return {
    id: session.id,
    receiptId: session.receiptId,
    receiptNo: session.receiptNo,
    status: session.status,
    operatorId,
    signedDigest: session.status === 'FINALIZED' && snapshot?.signedBy === operatorId ? snapshot?.signedDigest : null,
    layout,
    ticketDigest: ticketDigest({ buyerRevision: typeof snapshot?.buyerRevision === 'string' ? snapshot.buyerRevision : undefined, operatorId, id: session.id, receiptId: session.receiptId, customerId: receipt?.customerId === undefined ? session.customerId : receipt.customerId, orderId: receipt?.orderId, layout }),
    finalImageUrl: session.finalImageUrl,
    finalImageName: session.finalImageName,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}
