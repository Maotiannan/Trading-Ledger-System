import { expect, test } from '@playwright/test';
import { companyFileFixtures } from '../fixtures/customer-company-files.mjs';
import { ensureAdminInitialized, loginAsAdmin, uniqueSuffix } from './helpers/session';

test('company attachments append directly, survive reopening, and need no list GET after upload', async ({ page, request }, testInfo) => {
  await page.addInitScript(() => {
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      if (body instanceof FormData && body.get('action') === 'upload-company-file') {
        this.upload.addEventListener('loadstart', () => performance.mark('company-upload-start'), { once: true });
        this.upload.addEventListener('load', () => {
          performance.measure('company-upload-transfer', 'company-upload-start');
        }, { once: true });
      }
      return send.call(this, body);
    };
  });
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  const mark = uniqueSuffix('attachment').toUpperCase();
  const create = await page.request.post('/api/customer', { data: {
    action: 'create', mark, orderName: mark, name: 'Synthetic attachments', phone: '620321777', city: 'Conakry',
  } });
  expect(create.status()).toBe(200);
  await page.goto('/customers');
  const row = page.getByRole('row').filter({ has: page.getByText(mark, { exact: true }) });
  const open = () => row.getByRole('button', { name: /^(编辑客户|Edit customer)$/i }).click();
  await open();
  const dialog = page.getByRole('dialog');
  const input = dialog.getByLabel(/上传公司文件|Upload company file/i);
  await expect(input).toBeEnabled();

  const listRequests: string[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (req.method() === 'GET' && url.pathname === '/api/customer' && url.searchParams.get('action') === 'company-files') {
      listRequests.push(url.pathname);
    }
  });
  const timings = [];
  const fixtures = await companyFileFixtures();
  for (const fixture of fixtures) {
    const countBeforeUpload = listRequests.length;
    const post = page.waitForResponse(res => new URL(res.url()).pathname === '/api/customer'
      && res.request().method() === 'POST');
    await input.setInputFiles(fixture);
    const response = await post;
    expect(response.status()).toBe(200);
    const file = (await response.json()).data.file;
    expect(file.id).toBeTruthy();
    expect(await response.finished()).toBeNull();
    await expect(dialog.getByText(fixture.name, { exact: true })).toBeVisible();
    await expect(input).toBeEnabled();
    const transferMs = await page.evaluate(() => performance.getEntriesByName('company-upload-transfer').at(-1)?.duration);
    const saveMs = Number((await response.headerValue('server-timing'))?.match(/company_file_save;dur=([\d.]+)/)?.[1]);
    expect(transferMs).toBeGreaterThanOrEqual(0);
    expect(saveMs).toBeGreaterThanOrEqual(0);
    const postUploadListRequests = listRequests.length - countBeforeUpload;
    expect(postUploadListRequests).toBe(0);
    timings.push({ name: fixture.name, bytes: fixture.buffer.length, browserTransferMs: transferMs, serverSaveMs: saveMs, postUploadListRequests });
    const download = await page.request.get('/api/upload-image?' + new URLSearchParams({ path: file.path }));
    expect(download.status()).toBe(200);
    expect(await download.body()).toEqual(fixture.buffer);
  }

  await dialog.getByRole('button', { name: /删除文件|Delete file/i }).first().click();
  await expect(dialog.getByText(fixtures.at(-1)!.name, { exact: true })).toHaveCount(0);
  expect(listRequests).toHaveLength(0);
  await dialog.getByRole('button', { name: /取消|Cancel/i }).click();
  const reopenedList = page.waitForResponse((res) => {
    const url = new URL(res.url());
    return res.request().method() === 'GET' && url.pathname === '/api/customer'
      && url.searchParams.get('action') === 'company-files' && res.ok();
  });
  await open();
  await reopenedList;
  await expect(input).toBeEnabled();
  await expect(dialog.getByText(fixtures[0].name, { exact: true })).toBeVisible();
  await expect(dialog.getByText(fixtures.at(-1)!.name, { exact: true })).toHaveCount(0);

  const evidence = JSON.stringify(timings, null, 2);
  console.log('CUSTOMER_COMPANY_FILE_TIMINGS ' + JSON.stringify(timings));
  await testInfo.attach('company-file-timings.json', { body: evidence, contentType: 'application/json' });
});
