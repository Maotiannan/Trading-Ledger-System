import type { ReceiptGeneratorPaymentType } from '@/lib/receipt-generator-layout';
import { withinLimits, type Limits } from './settlement/limits';

export const DEPOSIT_POOL_INVOICE_NO = 'DEPOSIT_POOL';
export const UN_ASSOCIATED_POOL_INVOICE_NO = 'Un_Associated';
export const SYSTEM_POOL_INVOICE_NOS = new Set([DEPOSIT_POOL_INVOICE_NO, UN_ASSOCIATED_POOL_INVOICE_NO]);

export type ReceiptEntryDestination = 'formal' | 'deposit-pool' | 'unassociated';

export function receiptEntryDestination(invoiceNo?: string): ReceiptEntryDestination {
  if (invoiceNo === DEPOSIT_POOL_INVOICE_NO) return 'deposit-pool';
  if (!invoiceNo || invoiceNo === UN_ASSOCIATED_POOL_INVOICE_NO) return 'unassociated';
  return 'formal';
}

export type PaymentTypeClassification = 'Initial' | 'Final' | 'Full payment' | 'Std' | 'Deposit';

export type PaymentTypeClassificationInput = {
  limits?: Limits;
  balanceAfter: number | null;
  isPoolOrder: boolean;
  isDepositPayment: boolean;
  isFirstPayment: boolean;
};

export function classifyPaymentType(input: PaymentTypeClassificationInput): PaymentTypeClassification {
  if (!input.isPoolOrder && typeof input.balanceAfter === 'number' && withinLimits(input.balanceAfter, input.limits)) {
    if (input.isFirstPayment && !input.isDepositPayment) {
      return 'Full payment';
    }
    return 'Final';
  }

  if (input.isFirstPayment) {
    if (input.isDepositPayment) {
      return 'Deposit';
    }
    return 'Initial';
  }

  return 'Std';
}

export function mapPaymentTypeClassificationToReceiptGenerator(type: PaymentTypeClassification): ReceiptGeneratorPaymentType {
  if (type === 'Full payment') return 'Full';
  if (type === 'Std') return 'Standard';
  return type;
}
