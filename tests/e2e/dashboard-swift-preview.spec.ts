import { expect, test, type Locator } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { ensureAdminInitialized, loginAsAdmin, uniqueSuffix } from './helpers/session';

test('preview dialogs fit landscape images on desktop and narrow screens', async ({ page, request }) => {
  await ensureAdminInitialized(request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAsAdmin(page);
  const orderNo = uniqueSuffix('preview').toUpperCase();
  const imageName = 'synthetic-landscape.jpg';
  const buffer = await sharp({ create: { width: 2200, height: 680, channels: 3, background: '#235086' } }).jpeg().toBuffer();
  const upload = await page.request.post('/api/upload-image', { multipart: {
    action: 'upload', category: 'receipt-direct', file: { name: imageName, mimeType: 'image/jpeg', buffer },
  } });
  expect(upload.ok()).toBeTruthy();
  const assetPath = (await upload.json()).data.path;
  const receipt = await page.request.post('/api/receipt', { data: {
    action: 'direct-create', orderNo, customerMark: orderNo, usd: 20, imagePath: assetPath, imageName,
  } });
  expect(receipt.ok()).toBeTruthy();
  const detail = await page.request.post('/api/detail', { data: {
    action: 'direct-create', imagePath: assetPath, imageName, items: [{ mark: orderNo, orderNo, amount: 20 }],
  } });
  expect(detail.ok()).toBeTruthy();

  async function checkPreview(button: Locator, minWidth: number, viewportWidth: number) {
    await button.click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('img') });
    const img = dialog.getByRole('img');
    await expect.poll(() => img.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
    await expect.poll(async () => Math.round((await dialog.boundingBox())?.width ?? 0)).toBeGreaterThan(minWidth);
    const bounds = (await dialog.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewportWidth + 1);
    await expect.poll(() => img.evaluate(node => {
      const imgHeight = node.getBoundingClientRect().height;
      const parentHeight = node.parentElement!.getBoundingClientRect().height;
      return Math.abs(parentHeight - imgHeight);
    })).toBeLessThan(3);
    await dialog.getByRole('button', { name: 'Close' }).click();
  }

  await page.goto('/receipts');
  const receiptPreview = page.getByRole('row').filter({ hasText: orderNo }).getByTitle(/查看图片|View image/);
  await checkPreview(receiptPreview, 850, 1440);
  await page.setViewportSize({ width: 390, height: 650 });
  await page.getByRole('row').filter({ hasText: orderNo }).locator('[data-more]').click();
  await checkPreview(page.getByRole('dialog').getByRole('button', { name: /查看图片|View image/ }), 320, 390);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/details');
  const search = page.getByPlaceholder(/搜索|Search/).filter({ visible: true }).first();
  await search.fill(orderNo);
  await search.press('Enter');
  const detailPreview = page.getByTitle(/查看图片|View image/);
  await expect(detailPreview).toHaveCount(1);
  await checkPreview(detailPreview, 740, 1440);
  await page.setViewportSize({ width: 667, height: 375 });
  await checkPreview(detailPreview, 540, 667);
});

test('enables the optional Dashboard SWIFT card and opens its actual PDF only on click', async ({ page, request }) => {
  await ensureAdminInitialized(request);
  const endpoint = (url: string) => new URL(url).searchParams.get('action') === 'bank-transfer-swifts';
  const queries: string[] = [];
  page.on('request', req => { if (endpoint(req.url())) queries.push(req.url()); });
  await loginAsAdmin(page);
  const card = page.getByTestId('dashboard-bank-transfer-swifts');
  await expect(page.getByText(/待审批|Pending Approvals/).first()).toBeVisible();
  await expect(card).toHaveCount(0);
  expect(queries).toEqual([]);
  const previous = (await (await page.request.get('/api/settings?view=user-preferences')).json()).data.dashboardLayout;
  const senderName = uniqueSuffix('dashboard-pdf');
  const detail = await page.request.post('/api/detail', { data: {
    action: 'direct-create', items: [{ mark: senderName, orderNo: senderName, amount: 300 }],
  } });
  expect(detail.ok()).toBeTruthy();
  const detailId = (await detail.json()).data.id;
  const doc = await PDFDocument.create();
  doc.addPage([300, 280]).drawRectangle({ x: 15, y: 15, width: 50, height: 50 });
  const imageName = senderName + '.pdf';
  const stage = await page.request.post('/api/swift', { multipart: {
    action: 'recognize', file: { name: imageName, mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) },
  } });
  expect(stage.ok()).toBeTruthy();
  const image = (await stage.json()).data.image;
  const created = await page.request.post('/api/swift', { data: {
    action: 'direct-create', detailId, amount: 123.45, senderName, date: '2099-12-03', imagePath: image.path, imageName,
  } });
  expect(created.ok()).toBeTruthy();
  const requests: string[] = [];
  page.on('request', req => {
    if (new URL(req.url()).searchParams.get('path') === image.path) requests.push(req.url());
  });
  try {
    await page.goto('/settings');
    await page.getByRole('button', { name: /^(Dashboard 设置|Dashboard Settings)$/ }).click();
    const toggle = page.getByRole('switch', { name: /银行转账中 SWIFT|SWIFT in Bank Transfer/ });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    const saved = page.waitForResponse(res => new URL(res.url()).pathname === '/api/settings' && res.request().method() === 'POST');
    await page.getByRole('button', { name: /保存个人偏好|Save Personal Preferences/ }).click();
    expect((await saved).ok()).toBeTruthy();
    await page.goto('/dashboard');
    const row = card.getByRole('row').filter({ hasText: senderName });
    await expect(row).toContainText('$123.45');
    await expect(row).toContainText('03/12/2099');
    expect(queries.length).toBeGreaterThan(0);
    expect(requests).toEqual([]);
    await row.getByRole('button', { name: /预览水单|Preview SWIFT/ }).click();
    const preview = page.getByRole('dialog', { name: imageName });
    await expect(preview.locator('[data-page="1"] canvas')).toBeVisible();
    expect(requests.length).toBeGreaterThan(0);
  } finally {
    const reset = await page.request.post('/api/settings', { data: {
      action: 'update-user-preferences', preferences: { dashboardLayout: previous },
    } });
    expect(reset.ok()).toBeTruthy();
  }
});
