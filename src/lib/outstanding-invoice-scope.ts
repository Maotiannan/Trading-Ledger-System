import {buyerWhere} from './relocation/portions';
import type { Prisma } from '@prisma/client';
import { SYSTEM_POOL_INVOICE_NOS } from '@/lib/payment-type-classifier';

export const activeBusinessInvoiceWhere = {
  canceledAt: null,
  invNo: { notIn: [...SYSTEM_POOL_INVOICE_NOS] },
} satisfies Prisma.InvoiceWhereInput;

export function reminderInvoiceWhere(customerIds: string[]): Prisma.InvoiceWhereInput {
  return {
    ...activeBusinessInvoiceWhere,
    orders: { some: { canceledAt: null, ...buyerWhere(customerIds) } },
  };
}
