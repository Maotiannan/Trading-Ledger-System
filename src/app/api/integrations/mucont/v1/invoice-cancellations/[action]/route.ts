import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { parseJsonRequest } from '@/lib/http-body';
import { enforceRateLimit } from '@/lib/rate-limit';
import { authenticateInvoiceDelivery, invoiceErrorResponse } from '@/lib/integrations/mucont-invoice-http';
import { MucontInvoiceError } from '@/lib/integrations/mucont-invoice-contract';
import { staffCancellation } from '@/lib/integrations/invoice-cancellation';

export async function POST(request: NextRequest, context: { params: Promise<{ action: string }> }) {
  try {
    authenticateInvoiceDelivery(request);
    const action = z.enum(['preview', 'commit', 'receipt']).parse((await context.params).action);
    await enforceRateLimit('excelLookup', request, { identityHint: 'mucont-invoice-cancellation' });
    const data = await staffCancellation(action, await parseJsonRequest(request), request.headers.get('X-Staff-Session'));
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return invoiceErrorResponse(error instanceof z.ZodError
      ? new MucontInvoiceError(422, 'INVALID_CANCELLATION', 'Invalid cancellation request.') : error);
  }
}
