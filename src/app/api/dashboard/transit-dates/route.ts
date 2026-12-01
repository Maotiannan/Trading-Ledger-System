import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { withAuth } from '@/lib/route-auth';
import { buildOrderVisibilityWhere, getOwnerVisibleIds } from '@/lib/resource-visibility';
import { transitDatesRequest, transitDatesResponse } from '@/lib/dashboard-transit-dates';
import { invoiceSourceFetch } from '@/lib/integrations/mucont-invoice-upstream';

export const POST = withAuth(async (request, user) => {
  const input = transitDatesRequest.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ success: false }, { status: 400 });

  const requested = [...new Set(input.data.invoiceNos.filter(number => number.length <= 128))];
  const visible = await db.invoice.findMany({
    where: {
      invNo: { in: requested, notIn: ['DEPOSIT_POOL', 'Un_Associated'] },
      canceledAt: null,
      orders: { some: buildOrderVisibilityWhere(await getOwnerVisibleIds(user)) },
    },
    select: { invNo: true },
  });
  const numbers = new Set(visible.map(invoice => invoice.invNo));
  const invoiceNos = requested.filter(number => numbers.has(number));
  if (!invoiceNos.length) return NextResponse.json({ success: true, data: [] });

  try {
    const response = await invoiceSourceFetch('/integrations/muledger/invoices/transit-dates', {
      method: 'POST', body: JSON.stringify({ invoiceNos }),
    });
    const { items } = transitDatesResponse.parse(await response.json());
    return NextResponse.json({ success: true, data: items.filter(item => invoiceNos.includes(item.invoiceNo)) });
  } catch {
    return NextResponse.json({ success: false }, { status: 503 });
  }
});
