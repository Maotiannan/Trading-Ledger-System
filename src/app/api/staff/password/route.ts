import { NextRequest, NextResponse } from 'next/server';
import { changeCurrentUserPassword } from '@/lib/auth-service';
import { getStaffIdentity } from '@/lib/request-auth';
import { clearSessionCookie } from '@/lib/session';

export async function POST(request: NextRequest) {
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
  if (request.headers.get('sec-fetch-site') !== 'same-origin' ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    return new NextResponse(null, { status: 403, headers });
  }
  const redirect = (status: 'done' | 'failed') => new NextResponse(null, {
    status: 303, headers: { ...headers, Location: '/staff/password?' + status + '=1' },
  });
  try {
    const user = await getStaffIdentity(request);
    if (!user) return redirect('failed');
    const form = await request.formData();
    const oldPassword = form.get('oldPassword'), newPassword = form.get('newPassword');
    if (typeof oldPassword !== 'string' || typeof newPassword !== 'string') return redirect('failed');
    await changeCurrentUserPassword(user, { oldPassword, newPassword });
    const response = redirect('done');
    clearSessionCookie(response);
    return response;
  } catch {
    return redirect('failed');
  }
}
