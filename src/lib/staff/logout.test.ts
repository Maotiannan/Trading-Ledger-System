/** @jest-environment node */
import { createHash, randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/integrations/mucont/v1/staff/[action]/route';
import { db } from '@/lib/db';

jest.mock('@/lib/db', () => ({ db: { mutationIntent: { updateMany: jest.fn() } } }));

const update = db.mutationIntent.updateMany as jest.Mock;
const token = randomBytes(32).toString('hex');
const handle = randomBytes(32).toString('base64url');
const original = process.env.MUCONT_STAFF_SERVICE_TOKEN;
beforeEach(() => {
  update.mockReset();
  process.env.MUCONT_STAFF_SERVICE_TOKEN = token;
});
afterAll(() => {
  if (original === undefined) delete process.env.MUCONT_STAFF_SERVICE_TOKEN;
  else process.env.MUCONT_STAFF_SERVICE_TOKEN = original;
});

async function logout(session = handle, service = token, body = {}) {
  const request = new NextRequest('https://ledger.example.test/api/integrations/mucont/v1/staff/logout', {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + service, 'X-Staff-Session': session },
  });
  const response = await POST(request, { params: Promise.resolve({ action: 'logout' }) });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.has('set-cookie')).toBe(false);
  return [response.status, await response.json()];
}

test('logout only completes the exact staff session, without looking up the account or revealing prior state', async () => {
  update.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
  for (const result of await Promise.all([logout(), logout(), logout()])) {
    expect(result).toEqual([200, { revoked: true }]);
  }
  expect(update).toHaveBeenCalledTimes(3);
  expect(update).toHaveBeenCalledWith({
    where: { id: createHash('sha256').update(handle).digest('hex'), kind: 'staff.session.v1', completed: false },
    data: { completed: true },
  });
});

test('requires the service credential and a valid handle; no user selection', async () => {
  expect((await logout(handle, 'invalid'))[0]).toBe(403);
  expect((await logout(''))[0]).toBe(403);
  expect((await logout(handle, token, { userId: 'other' }))[0]).toBe(400);
  expect(update).not.toHaveBeenCalled();
});

test('storage failure remains retryable without leaking details', async () => {
  update.mockRejectedValueOnce(new Error('synthetic failure')).mockResolvedValueOnce({ count: 0 });
  expect(await logout()).toEqual([503, { error: { code: 'UNAVAILABLE' } }]);
  expect(await logout()).toEqual([200, { revoked: true }]);
});
