import { db } from '@/lib/db';
import { withAuth } from '@/lib/route-auth';
import { parseJsonRequest } from '@/lib/http-body';
import { createApiSuccessResponse } from '@/lib/api-success-response';
import { toApiErrorResponse } from '@/lib/api-error-response';
import { readBook } from '@/lib/relocation/book';
import { decideRelocation, relocationInbox } from '@/lib/relocation/service';
import { customerAccessWhere } from '@/lib/customer-scope';

const fallback = { code: 'INTERNAL_ERROR', status: 500, message: '订单转移失败 / Order relocation failed' } as const;
export const GET = withAuth(async (req, user) => {
  try {
    const q = req.nextUrl.searchParams;
    const action = q.get('action');
    const search = (q.get('q') || '').trim().slice(0, 100);
    const data =
      action === 'inbox'
        ? await relocationInbox(user)
        : action === 'targets'
          ? await db.customer.findMany({
              where: {
                ...await customerAccessWhere(user),
                OR: [
                  { name: { contains: search } },
                  { mark: { contains: search } },
                  { orderName: { contains: search } },
                ],
              },
              take: 30,
              orderBy: [{ mark: 'asc' }, { id: 'asc' }],
              select: { id: true, mark: true, name: true },
            })
          : await db.$transaction(async (tx) => (await readBook(tx, user, q.get('orderId') || '')).view);
    return createApiSuccessResponse({ data }, req, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return toApiErrorResponse(error, fallback, req);
  }
});
export const POST = withAuth(async (req, user) => {
  try {
    return createApiSuccessResponse({ data: await decideRelocation(user, await parseJsonRequest(req)) }, req);
  } catch (error) {
    return toApiErrorResponse(error, fallback, req);
  }
});
