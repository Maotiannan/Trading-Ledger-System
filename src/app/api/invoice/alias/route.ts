import { z } from 'zod';
import { withAuth } from '@/lib/route-auth';
import { parseJsonRequest } from '@/lib/http-body';
import { createApiError } from '@/lib/api-error';
import { toApiErrorResponse } from '@/lib/api-error-response';
import { createApiSuccessResponse } from '@/lib/api-success-response';
import { updateInvoiceAlias } from '@/lib/invoice-rename-service';

const input = z.strictObject({
  invoiceId: z.string().min(1), expectedInvNo: z.string().min(1),
  expectedAlias: z.string().nullable(), alias: z.string(),
});

export const POST = withAuth(async (request, user) => {
  try {
    const parsed = input.safeParse(await parseJsonRequest(request));
    if (!parsed.success) throw createApiError({ code: 'BAD_REQUEST', status: 400, message: '请求体格式错误' });
    const { invoiceId, expectedInvNo, ...edit } = parsed.data;
    return createApiSuccessResponse(await updateInvoiceAlias(user, invoiceId, expectedInvNo, edit), request);
  } catch (error) {
    return toApiErrorResponse(error, { code: 'INTERNAL_ERROR', status: 500, message: '服务器错误' }, request);
  }
});
