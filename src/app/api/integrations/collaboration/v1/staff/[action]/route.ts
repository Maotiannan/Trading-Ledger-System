import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isApiError } from '@/lib/api-error';
import { collaborationAction } from '@/lib/staff/collaboration';
import { StaffUnauthorized } from '@/lib/staff/credentials';
import { StaffDenied } from '@/lib/staff/session';

const headers = {'Cache-Control':'no-store'};

export async function POST(request: NextRequest, context: {params:Promise<{action:string}>}) {
  try {
    return NextResponse.json(await collaborationAction(request,(await context.params).action),{headers});
  } catch (error) {
    const status = error instanceof StaffUnauthorized ? 401 : error instanceof StaffDenied ? 403 :
      error instanceof z.ZodError ? 400 : isApiError(error) ? error.status :
      (error as {code?:string})?.code==='P2002' ? 409 : 503;
    const code = status===401?'AUTH_REQUIRED':status===403?'ACCESS_DENIED':status===409?'CONFLICT':
      status===429?'RATE_LIMITED':status>=500?'UNAVAILABLE':'INVALID_REQUEST';
    return NextResponse.json({error:{code}},{status,headers});
  }
}
