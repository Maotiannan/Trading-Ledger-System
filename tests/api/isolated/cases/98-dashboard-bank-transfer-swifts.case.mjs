import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

export const name = 'dashboard-bank-transfer-swifts';

export default async function run(t) {
  const url = new URL(process.env.DATABASE_URL || '');
  if (url.hostname !== '127.0.0.1' || url.port !== '3307' || url.pathname !== '/trading_ledger_test') {
    throw new Error('Isolated database required');
  }
  const resource = '/api/dashboard?action=bank-transfer-swifts';
  const anonymous = await fetch(new URL(resource, t.baseUrl));
  t.assertEqual(anonymous.status, 401, 'no shared fixture session is sent on the anonymous request');
  await anonymous.arrayBuffer();
  await t.initAdmin();
  await t.loginAdmin();
  const key = t.unique('swifts-dashboard');
  const password = 'SwiftsFixture@2026!';
  const emails = ['a', 'b'].map(branch => key + '-' + branch + '@example.test');
  const owners = [];
  for (const email of emails) {
    owners.push((await t.createUser({ email, password, role: 'SALES', name: email })).data.data.id);
  }
  const db = new PrismaClient();
  try {
    const [detailA, detailB] = await Promise.all(owners.map(createdBy => db.detail.create({ data: { createdBy, totalAmount: 1000 } })));
    const create = (detail, fields) => db.swift.create({ data: { detailId: detail.id, createdBy: detail.createdBy, ...fields } });
    const file = key + '.pdf';
    const imageUrl = '/upload/images/' + file;
    await writeFile(path.join(process.env.UPLOAD_DIR, file), '%PDF-1.7 isolated attachment');
    const flagged = await create(detailA, {
      amount: '7.43', date: new Date('2026-12-02T00:00:00Z'), senderName: 'Flagged sender',
      hasError: true, errorMessage: 'Synthetic discrepancy', imageUrl, imageName: file,
    });
    const last = await create(detailA, { amount: '10.01', date: null, senderName: 'No date' });
    for (let i = 0; i < 19; i += 1) {
      await create(detailA, { amount: '10.01', date: new Date('2026-12-01T00:00:00Z'), createdAt: new Date(i * 1000) });
    }
    const [listedB] = await Promise.all([
      create(detailB, { amount: '8.11', senderName: 'Branch B' }),
      create(detailA, { amount: 500, status: 'RECEIVED' }),
      create(detailA, { amount: 500, status: 'ERROR', hasError: true }),
    ]);
    const read = page => t.request('GET', resource + '&page=' + page, { expectedStatus: 200 });
    const asset = '/api/upload-image?' + new URLSearchParams({ path: imageUrl });
    await t.logout();
    await t.login(emails[0], password);
    const first = await read(1);
    const payload = first.data.data;
    t.assertEqual(first.headers.get('cache-control'), 'private, no-store', 'scoped rows are not cached');
    t.assertEqual(payload.pagination.totalItems, 21, 'only visible Bank_Transfer rows count, including the flagged row');
    t.assertEqual(payload.totalAmount, 207.63, 'cent-accurate total includes all pages and the flagged amount');
    t.assertEqual(payload.items.length, 20, 'first page is bounded');
    t.assertEqual(payload.items[0].id, flagged.id, 'latest transfer date comes first');
    t.assertEqual(payload.items[0].hasError, true, 'row retains exception');
    t.assertEqual(payload.items[0].errorMessage, 'Synthetic discrepancy', 'row retains readable reason');
    t.assertOk(payload.items.every(row => row.status === 'Bank_Transfer' && row.id !== listedB.id), 'page excludes other statuses and branch B');
    t.assertOk(!('bankTransferSwifts' in (await t.request('GET', '/api/dashboard?action=summary', { expectedStatus: 200 })).data.data),
      'ordinary dashboard summary does not carry SWIFT rows');
    const second = (await read(2)).data.data;
    t.assertEqual(second.totalAmount, payload.totalAmount, 'aggregate is independent of the current page');
    t.assertEqual(second.items[0].id, last.id, 'missing transfer date sorts after known dates');
    t.assertEqual(second.items[0].date, null, 'no-date row does not substitute a creation date');
    t.assertEqual((await read(100)).data.data.pagination.page, 2, 'out-of-range page clamps');
    const attachment = await t.request('GET', asset, { expectedStatus: 200 });
    t.assertEqual(attachment.headers.get('content-type'), 'application/pdf', 'existing authorized file route serves the PDF');
    await t.logout();
    await t.login(emails[1], password);
    const isolated = (await read(1)).data.data;
    t.assertEqual(isolated.pagination.totalItems, 1, 'branch B sees only its own SWIFT');
    t.assertEqual(isolated.items[0].id, listedB.id, 'card does not reveal branch A rows');
    t.assertEqual(isolated.totalAmount, 8.11, 'aggregate also respects branch scope');
    await t.request('GET', asset, { expectedStatus: 403 });
  } finally {
    await t.logout();
    await db.$disconnect();
  }
}
