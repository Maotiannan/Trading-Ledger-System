import { staffConfigured } from '@/lib/staff/session';
import { createApiError } from '@/lib/api-error';
import { NextRequest, NextResponse } from 'next/server';
import { authenticateInvoiceDelivery, invoiceErrorResponse } from '@/lib/integrations/mucont-invoice-http';
import { listMucontOrderConflicts } from '@/lib/integrations/mucont-order-conflicts';
import { parseJsonRequest } from '@/lib/http-body';

export async function POST(request: NextRequest) {
  try {
    authenticateInvoiceDelivery(request);
    if (staffConfigured()) throw createApiError({code:'FORBIDDEN',status:403,message:'Use staff order conflicts.'});
    return NextResponse.json(await listMucontOrderConflicts(await parseJsonRequest(request)), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) { return invoiceErrorResponse(error); }
}
