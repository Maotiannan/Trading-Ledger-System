import type { ReceiptGeneratorLayoutData } from '@/lib/receipt-generator-layout';
import type { SigningVault } from './signing-vault';

export type SigningTicket = {
 buyers?:import('@/lib/relocation/collection').Buyer[];buyerId?:string;
  id: string; receiptId: string; receiptNo: string; operatorId: string; status: string; canFinalize: boolean;
  layout: ReceiptGeneratorLayoutData; ticketDigest: string; signedDigest?: string; finalImageUrl?: string | null;
};
export type Side = 'receiver' | 'payer';
type Signature = { digest: string; image: string };
export type SigningDraft = {
  ticket: SigningTicket; receiver: Signature | null; payer: Signature | null; uncertain: boolean;
};
export function draftKey(ticket: SigningTicket) { return 'ticket:' + ticket.id + ':' + ticket.receiptId; }
export async function loadSigningDraft(v: SigningVault, sessionId: string) {
  const keys = v.keys('ticket:' + sessionId + ':');
  if (keys.length !== 1) return null;
  const draft = await v.get<SigningDraft>(keys[0]);
  if (!draft || draft.ticket.operatorId !== v.owner || draft.ticket.id !== sessionId || draftKey(draft.ticket) !== keys[0]) return null;
  return draft;
}
export function reconcileTicket(ticket: SigningTicket, saved: SigningDraft | null): SigningDraft {
  const same = saved && draftKey(ticket) === draftKey(saved.ticket) && ticket.operatorId === saved.ticket.operatorId;
  const digest = ticket.status === 'FINALIZED' ? ticket.signedDigest : ticket.ticketDigest;
  return { ticket, receiver: same && saved.receiver?.digest === digest ? saved.receiver : null,
    payer: same && saved.payer?.digest === digest ? saved.payer : null, uncertain: !!same && saved.uncertain };
}
