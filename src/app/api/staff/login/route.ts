import { NextRequest, NextResponse } from 'next/server';
import { validateUser } from '@/lib/auth';
import { enforceRateLimit } from '@/lib/rate-limit';
import { parseJsonRequest } from '@/lib/http-body';
import { createSessionToken, setSessionCookie, getSessionCookieName } from '@/lib/session';

export async function POST(request:NextRequest) {
  const headers={'Cache-Control':'no-store'};
  const type=request.headers.get('content-type')?.split(';')[0];
  const native=type==='application/x-www-form-urlencoded';
  if (request.headers.get('sec-fetch-site')!=='same-origin' || (!native && type!=='application/json'))
    return new NextResponse(null,{headers,status:403});
  try {
    const fields=native ? Object.fromEntries(await request.formData()) : await parseJsonRequest(request);
    const {email,password}=fields;
    const query=new URLSearchParams();
    if (native) {
      for (const key of ['client_id','state','code_challenge_method','code_challenge']) {
        const value=fields[key];
        if (typeof value!=='string' || !/^[\w.-]{1,256}$/.test(value)) return new NextResponse(null,{headers,status:400});
        query.set(key,value);
      }
    }
    const redirect=(path:string)=>new NextResponse(null,{status:303,headers:{...headers,'Referrer-Policy':'no-referrer',Location:path}});
    if (typeof email!=='string' || typeof password!=='string' || !email || !password) return new NextResponse(null,{headers,status:400});
    await enforceRateLimit('login',request,{identityHint:email});
    const user=await validateUser(email,password);
    if (!user || !user.contAccess) return native ? redirect('/staff/login?'+query+'&failed=1') : new NextResponse(null,{headers,status:401});
    const response=native ? redirect('/api/staff/authorize?'+query) : NextResponse.json({success:true},{headers});
    const token=createSessionToken(user.id,user.sessionVersion);
    if (user.ledgerAccess) setSessionCookie(response,token);
    else {
      response.cookies.set(getSessionCookieName(),token,{httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'strict',path:'/',maxAge:604800});
      response.cookies.set('ledger_signing','',{maxAge:0,path:'/'});
    }
    return response;
  } catch { return new NextResponse(null,{headers,status:429}); }
}
