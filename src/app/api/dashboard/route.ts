import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/route-auth';
import { createApiError } from '@/lib/api-error';
import { toApiErrorResponse } from '@/lib/api-error-response';
import { createApiSuccessResponse } from '@/lib/api-success-response';
import { getDashboardBankTransferSwifts } from '@/lib/dashboard-bank-transfer-swifts';
import { getDashboardSummary } from '@/lib/dashboard-summary-service';
import { logger } from '@/lib/logger';

export const GET = withAuth(async (request: NextRequest, currentUser) => {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') || '';

    if (action === 'bank-transfer-swifts') {
      const data = await getDashboardBankTransferSwifts(currentUser, Number(searchParams.get('page')));
      return createApiSuccessResponse({ data }, request, { headers: { 'Cache-Control': 'private, no-store' } });
    }

    if (action !== 'summary') {
      throw createApiError({
        code: 'INVALID_ACTION',
        status: 400,
        message: '未知操作',
        detail: { action },
      });
    }

    const summary = await getDashboardSummary(currentUser);
    return NextResponse.json({ success: true, data: summary }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    logger.error('Dashboard API error', error);
    return toApiErrorResponse(error, {
      code: 'INTERNAL_ERROR',
      status: 500,
      message: '服务器错误',
    }, request);
  }
});
