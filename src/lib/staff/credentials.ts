import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { createApiError } from '@/lib/api-error';
import { validateUser } from '@/lib/auth';
import { changeCurrentUserPassword } from '@/lib/auth-service';
import { enforceRateLimit } from '@/lib/rate-limit';
import { parseJsonRequest } from '@/lib/http-body';
import { runInTransaction } from '@/lib/transaction';
import { staffSelect, staffSnapshot } from './policy';
import { issueStaffSession, staffSession, StaffDenied } from './session';

const login = z.strictObject({ email: z.string().trim().min(1).max(191), password: z.string().min(1) });
const password = z.strictObject({ oldPassword: z.string().min(1), newPassword: z.string().min(8) });
export class StaffUnauthorized extends Error {}

async function currentSession(handle: string | null) {
  try {
    return await runInTransaction(tx => staffSession(tx, handle));
  } catch (error) {
    if (error instanceof StaffDenied) throw new StaffUnauthorized();
    throw error;
  }
}

// The caller has already authenticated the Cont service, not a browser session.
export async function staffCredentials(request: NextRequest, action: 'login' | 'password') {
  const headers = request.headers;
  if (['cookie', 'origin', 'sec-fetch-site'].some(key => headers.has(key)) ||
      (action === 'login' && headers.has('x-staff-session'))) throw new StaffDenied();
  if (request.nextUrl.search || !/^application\/json(?:\s*;|$)/i.test(headers.get('content-type') || '')) {
    throw createApiError({code:'BAD_REQUEST',status:400,message:'Invalid request'});
  }
  const body = await parseJsonRequest(request);
  if (action === 'login') {
    const input = login.parse(body);
    const key = createHash('sha256').update(input.email.normalize('NFKC').toLowerCase()).digest('hex');
    await enforceRateLimit('login', request, { staffKey: 'login:' + key });
    const user = await validateUser(input.email, input.password);
    if (!user) throw new StaffUnauthorized();
    if (!user.contAccess) throw new StaffDenied();
    return runInTransaction(async tx => {
      await tx.$queryRaw`SELECT id FROM User WHERE id = ${user.id} FOR UPDATE`;
      const snapshot = staffSnapshot(await tx.user.findMany({select: staffSelect}), user.id);
      if (!snapshot) throw new StaffDenied();
      if (snapshot.sessionVersion !== user.sessionVersion) throw new StaffUnauthorized();
      return issueStaffSession(tx, snapshot);
    });
  }

  const input = password.parse(body);
  const handle = headers.get('x-staff-session');
  const {snapshot, intent} = await currentSession(handle);
  const id = snapshot.userId;
  await enforceRateLimit('login', request, { staffKey: 'password:' + id });
  // Hash outside locks. Recheck revocation, expiry, concurrent logout and grants at commit.
  await changeCurrentUserPassword({id}, input, async tx => {
    await tx.$queryRaw`SELECT id FROM User WHERE id = ${id} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM MutationIntent WHERE id = ${intent.id} FOR UPDATE`;
    const fresh = await staffSession(tx, handle).catch(error => {
      if (error instanceof StaffDenied) throw new StaffUnauthorized();
      throw error;
    });
    if (fresh.snapshot.userId !== id || fresh.snapshot.sessionVersion !== snapshot.sessionVersion) {
      throw new StaffUnauthorized();
    }
  });
  return {success: true};
}
