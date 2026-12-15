import { NextRequest } from 'next/server';
import { UserRole } from '@prisma/client';
import { db } from '@/lib/db';
import { getSessionCookieName, verifySessionToken } from '@/lib/session';

export interface CurrentUser {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  level: number;
  parentId: string | null;
  createdById: string | null;
  sessionVersion?: number;
  contAccess?: boolean;
  ledgerAccess?: boolean;
}

export async function getCurrentUser(request: NextRequest): Promise<CurrentUser | null> {
  const user = await getStaffIdentity(request);
  if (!user?.ledgerAccess) return null;
  return user;
}

export async function getStaffIdentity(request: NextRequest) {
  const token = request.cookies.get(getSessionCookieName())?.value;
  if (!token) return null;

  const payload = verifySessionToken(token);
  if (!payload) return null;

  const user = await db.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, email: true, name: true, role: true, level: true, parentId: true, createdById: true, disabledAt: true, sessionVersion: true, ledgerAccess: true, contAccess: true },
  });
  if (!user || user.disabledAt || (user.sessionVersion ?? 0) !== (payload.version ?? 0)) return null;
  return user;
}
