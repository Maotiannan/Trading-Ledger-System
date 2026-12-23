/** @jest-environment node */
import { createHash, randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/integrations/mucont/v1/staff/[action]/route';
import { db } from '@/lib/db';
import { delegationId, delegationKind } from './session';
import fixture from '../../../tests/fixtures/staff-v1.json';

jest.mock('@/lib/db', () => ({ db: {
  $transaction: jest.fn((fn) => fn(db)),
  mutationIntent: { findUnique: jest.fn() },
  user: { findMany: jest.fn() },
} }));

const { base, delegation, delegationCreate } = fixture.backchannel;
const header = delegation.headers['X-Staff-Delegation'];
const staff = { id: 'sales-b', parentId: 'root', role: 'SALES', level: 3, contAccess: true, ledgerAccess: false, sessionVersion: 7 };
const intent = {
  actorId: staff.id, fingerprint: delegationCreate.request.proofHash, kind: delegationKind, completed: false,
  result: { version: 7, expires: Date.now() + 86400000 },
};
const secret = randomBytes(32).toString('hex');
const previous = process.env.MUCONT_STAFF_SERVICE_TOKEN;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.MUCONT_STAFF_SERVICE_TOKEN = secret;
  (db.mutationIntent.findUnique as jest.Mock).mockResolvedValue(intent);
  (db.user.findMany as jest.Mock).mockResolvedValue([{ id: 'root', role: 'ADMIN', level: 1 }, staff]);
});
afterAll(() => {
  if (previous === undefined) delete process.env.MUCONT_STAFF_SERVICE_TOKEN;
  else process.env.MUCONT_STAFF_SERVICE_TOKEN = previous;
});

async function post(action: string, extra = {}, body = {}, query = '') {
  const request = new NextRequest('https://ledger.example.test'+base+action+query, {
    method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer '+secret, ...delegation.headers, ...extra,
    }, body: JSON.stringify(body),
  });
  const response = await POST(request, { params: Promise.resolve({ action }) });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.has('set-cookie')).toBe(false);
  const data = await response.json();
  for (const value of [secret, header.split('.')[1], intent.fingerprint]) {
    expect(JSON.stringify(data).includes(value)).toBe(false);
  }
  return { status: response.status, data };
}

test('wire proof hashes the encoded ASCII string; live snapshot contains no grant to Ledger', async () => {
  const [keyId, proof] = header.split('.');
  expect(createHash('sha256').update(proof, 'ascii').digest('hex')).toBe(intent.fingerprint);
  expect(await post('introspect')).toMatchObject({ status: 200, data: {
    userId: staff.id, ledgerAccess: false, contAccess: true, sessionVersion: 7,
  } });
  expect(db.mutationIntent.findUnique).toHaveBeenCalledWith({ where: { id: delegationId(keyId) } });
});

test('no authority confusion, even on service-only actions or with another valid header', async () => {
  for (const action of ['login','exchange','logout','password','delegationCreate','delegationRevoke',
    'directory','orderConflicts','prepaymentPreview','handoverAuthority','unknown']) {
    expect((await post(action)).status).toBe(403);
  }
  for (const extra of [{ Authorization: 'Bearer invalid' }, { 'X-Staff-Session': 's'.repeat(43) },
    { Origin: 'https://example.test' }, { Cookie: 'x=y' }, { 'Sec-Fetch-Site': 'cross-site' },
    { 'Content-Type': 'text/plain' }]) {
    expect((await post('customers', extra)).status).toBe(403);
  }
  expect((await post('introspect', {}, {}, '?other=1')).status).toBe(403);
  expect((await post('introspect', {}, { userId: 'other' })).status).toBe(400);
  expect(db.$transaction).not.toHaveBeenCalled();
});

test('bad or missing proof, wrong record type, expiry, revocation, disable and grant changes fail closed', async () => {
  const denied = { status: 403, data: { error: { code: 'ACCESS_DENIED' } } };
  for (const value of ['', header+', '+header, header.slice(0,-1), header.slice(0,-1)+'Z']) {
    expect(await post('introspect', { 'X-Staff-Delegation': value })).toEqual(denied);
  }
  for (const record of [null, {...intent, completed:true}, {...intent, kind:'staff.session.v1'},
    {...intent, result:{ version:7, expires:Date.now()-1 }}]) {
    (db.mutationIntent.findUnique as jest.Mock).mockResolvedValueOnce(record);
    expect(await post('introspect')).toEqual(denied);
  }
  for (const changed of [{ disabledAt:new Date() }, { sessionVersion:8 }, { contAccess:false }]) {
    (db.user.findMany as jest.Mock).mockResolvedValueOnce([{id:'root',role:'ADMIN',level:1}, {...staff,...changed}]);
    expect(await post('introspect')).toEqual(denied);
  }
  (db.mutationIntent.findUnique as jest.Mock).mockRejectedValueOnce(new Error('unavailable'));
  expect(await post('introspect')).toEqual({ status:503, data:{ error:{code:'UNAVAILABLE'} } });
});
