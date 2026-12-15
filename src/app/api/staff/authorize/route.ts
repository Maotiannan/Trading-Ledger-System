import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getStaffIdentity } from '@/lib/request-auth';
import { authorizeCode, callbackUrl } from '@/lib/staff/session';

const query=z.strictObject({client_id:z.literal('mucont'),code_challenge_method:z.literal('S256'),
  code_challenge:z.string().regex(/^[\w-]{43}$/),state:z.string().regex(/^[\w.-]{16,256}$/)});
const headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer'};
export async function GET(request:NextRequest) {
  const params=request.nextUrl.searchParams;
  const parsed=query.safeParse(Object.fromEntries(params));
  if (!parsed.success || params.size!==4) return new NextResponse(null,{status:400,headers});
  try {
    const url=callbackUrl();
    const user=await getStaffIdentity(request);
    // A cross-site navigation omits Strict cookies. Re-enter from a Ledger
    // document without exposing a code or relaxing the session cookie.
    if (!user && request.headers.get('sec-fetch-site') === 'cross-site') {
      const target = '/api/staff/authorize?' + new URLSearchParams(parsed.data).toString().replaceAll('&', '&amp;');
      return new NextResponse(
        '<!doctype html><meta http-equiv="refresh" content="0;url=' + target + '"><a href="' + target + '">Continue</a>',
        { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" } },
      );
    }
    if (!user) return new NextResponse(null,{status:303,headers:{...headers,Location:'/staff/login?'+params}});
    url.searchParams.set('state',parsed.data.state);
    if (!user.contAccess) url.searchParams.set('error','access_denied');
    else url.searchParams.set('code',await authorizeCode(user.id,user.sessionVersion,parsed.data.code_challenge));
    return NextResponse.redirect(url,{status:303,headers});
  } catch {
    return new NextResponse(null,{status:503,headers});
  }
}
