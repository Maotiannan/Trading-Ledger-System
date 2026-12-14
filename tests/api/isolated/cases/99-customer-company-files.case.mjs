import assert from 'node:assert/strict';
import { companyFileFixtures } from '../../../fixtures/customer-company-files.mjs';

export const name = 'customer-company-files';

export default async function run(t) {
  await t.initAdmin();
  await t.loginAdmin();
  const mark = t.unique('attachment').toUpperCase();
  const post = (json, expectedStatus = 200) => t.request('POST', '/api/customer', { json, expectedStatus });
  const { data: { data: customer } } = await post({
    action: 'create', mark, orderName: mark, name: mark, phone: '620123777',
    city: 'Conakry', companyName: 'Original synthetic company',
  });
  const batch = (await companyFileFixtures()).map((file) => ({ ...file, filePath: t.writeTempFile(file.name, file.buffer) }));
  const upload = (action, file, expectedStatus = 200) => t.request('POST', '/api/customer', {
    form: { action, customerId: customer.id, file: { filePath: file.filePath, filename: file.name, contentType: file.mimeType } },
    expectedStatus,
  });
  const read = (path, cookie) => fetch(t.baseUrl + '/api/upload-image?' + new URLSearchParams({ path }), {
    headers: cookie ? { cookie } : {},
  });
  const byCustomer = '/api/customer?' + new URLSearchParams({ action: 'company-files', customerId: customer.id });
  const initial = [];
  for (const action of ['upload-company-file', 'recognize-company-file']) {
    for (const fixture of batch) {
      const result = await upload(action, fixture);
      const data = result.data?.data;
      const attachment = data?.file;
      assert(attachment?.id && !Number.isNaN(Date.parse(attachment.createdAt)));
      assert(attachment.path.startsWith('/upload/images/customers/files/'));
      assert.equal(attachment.name, fixture.name);
      assert.equal(attachment.mimeType, fixture.mimeType);
      assert.equal(attachment.sizeBytes, fixture.buffer.length);
      if (action === 'recognize-company-file') {
        assert.deepEqual(data.ocrResult, { companyName: null, companyAddress: null, city: null });
        assert.equal(data.recognitionMessage, null);
        assert.equal(data.currentValues.companyName, 'Original synthetic company');
      } else {
        assert(!Object.hasOwn(data, 'ocrResult'));
      }
      const file = await read(attachment.path, t.cookieHeader());
      assert.equal(file.status, 200);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), fixture.buffer);
      initial.push(attachment);
    }
  }
  assert.equal(new Set(initial.map(file => file.id)).size, 8);
  const list = (await t.request('GET', byCustomer, { expectedStatus: 200 })).data.data;
  assert.deepEqual(new Map(list.map(file => [file.id, file])), new Map(initial.map(file => [file.id, file])));

  const invalid = { ...batch[0], filePath: t.writeTempFile('invalid.txt', 'Not a PDF') };
  await upload('upload-company-file', invalid, 400);
  const sales = mark.toLowerCase() + '-sales@example.com';
  const viewer = mark.toLowerCase() + '-user@example.com';
  const password = 'AttachmentFixture@2026!';
  await t.createUser({ email: sales, password, role: 'SALES', name: 'Synthetic sales' });
  await t.createUser({ email: viewer, password, role: 'USER', name: 'Synthetic viewer' });

  const first = initial[0];
  assert.equal((await read(first.path)).status, 401);
  await t.logout();
  await t.login(sales, password);
  await upload('upload-company-file', batch[0], 404);
  await t.request('GET', byCustomer, { expectedStatus: 404 });
  await post({ action: 'delete-company-file', assetId: first.id }, 404);
  assert.equal((await read(first.path, t.cookieHeader())).status, 403);

  await t.logout();
  await t.login(viewer, password);
  await upload('recognize-company-file', batch[0], 403);

  await t.logout();
  await t.loginAdmin();
  await post({ action: 'delete-company-file', assetId: first.id });
  assert.equal((await read(first.path, t.cookieHeader())).status, 403);
  const remaining = (await t.request('GET', byCustomer, { expectedStatus: 200 })).data.data;
  assert.equal(remaining.length, 7);
  assert(!remaining.some(file => file.id === first.id));
  await post({ action: 'delete-company-file', assetId: first.id });
  const entries = (await t.request('GET', '/api/recovery', { expectedStatus: 200 })).data.data
    .filter(row => row.kind === 'CUSTOMER_FILE' && row.resourceId === first.id);
  assert.equal(entries.length, 1);
  await t.request('POST', '/api/recovery', { json: { id: entries[0].id }, expectedStatus: 200 });
  assert.equal((await read(first.path, t.cookieHeader())).status, 200);
  await t.logout();
}
