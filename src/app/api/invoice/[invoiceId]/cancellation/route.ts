import { NextRequest } from 'next/server';
import { withRole } from '@/lib/route-auth';
import { createApiSuccessResponse } from '@/lib/api-success-response';
import { parseJsonRequest } from '@/lib/http-body';
import { historicalCancellation } from '@/lib/integrations/invoice-cancellation';
import { invoiceErrorResponse } from '@/lib/integrations/mucont-invoice-http';

export async function POST(request: NextRequest, context: { params: Promise<{ invoiceId: string }> }) {
  const { invoiceId } = await context.params;
  return withRole('ADMIN', async (req, user) => {
    try {
      const data = await historicalCancellation(user, invoiceId, await parseJsonRequest(req));
      return createApiSuccessResponse({ data }, req, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) { return invoiceErrorResponse(error); }
  })(request);
}
