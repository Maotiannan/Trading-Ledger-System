import { expect, test, type Locator, type Page } from '@playwright/test';
import { ensureAdminInitialized, loginAsAdmin, uniqueSuffix } from './helpers/session';

async function drawSignature(canvas: Locator) {
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('Signature canvas is not visible');
  }

  const startX = box.x + box.width * 0.2;
  const startY = box.y + box.height * 0.55;
  const endX = box.x + box.width * 0.8;
  const endY = box.y + box.height * 0.35;
  const midX = box.x + box.width * 0.55;
  const midY = box.y + box.height * 0.75;

  await canvas.page().mouse.move(startX, startY);
  await canvas.page().mouse.down();
  await canvas.page().mouse.move(midX, midY, { steps: 6 });
  await canvas.page().mouse.move(endX, endY, { steps: 6 });
  await canvas.page().mouse.up();
}

async function createCustomerAndInvoice(page: Page, suffix: string) {
  const api = page.context().request;
  const mark = `SGR-${suffix}`;
  const orderNo = `${mark}-01`;
  const invNo = `INV-${suffix}`;

  const createCustomer = await api.post('/api/customer', {
    data: {
      action: 'create',
      mark,
      orderName: mark,
      name: `Signed Receipt ${suffix}`,
      phone: `623${Math.floor(Math.random() * 900000 + 100000)}`,
      city: 'Conakry',
    },
  });
  expect(createCustomer.ok()).toBeTruthy();

  const createInvoice = await api.post('/api/invoice', {
    data: {
      invNo,
      orders: [
        {
          orderNo,
          amount: 2500,
          customerMark: mark,
          customerName: mark,
        },
      ],
    },
  });
  expect(createInvoice.ok()).toBeTruthy();

  return { mark, orderNo, invNo };
}

test('admin signs a balance transfer and can see the original in the all-states filter', async ({ page, request }) => {
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  const suffix = uniqueSuffix('signed-move');
  const { mark, orderNo: target } = await createCustomerAndInvoice(page, suffix);
  const source = `${mark}-02`;
  const reference = suffix.toUpperCase();
  const api = page.context().request;
  expect((await api.post('/api/receipt', { data: {
    action: 'direct-create', receiptNo: reference, orderNo: source, customerMark: mark, payer: mark,
    usd: 300, isDeposit: true,
  } })).ok()).toBeTruthy();

  await page.goto('/invoices');
  await page.getByText('DEPOSIT_POOL', { exact: true }).click();
  const depositTransfer = page.getByRole('row', { name: new RegExp(source, 'i') }).getByTitle(/转移余额|Transfer Balance/);
  await expect(depositTransfer).toBeVisible();
  await depositTransfer.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel(/原收据|Source receipt/)).not.toHaveValue('');
  await dialog.getByPlaceholder(/输入目标订单号|Enter target order number/).fill(target);
  await dialog.getByRole('button', { name: /进入签名|Continue to signing/ }).click();
  await page.waitForURL(/\/receipt-generator\//);
  await drawSignature(page.locator('[data-testid="receiver-signature-pad"] canvas'));
  await drawSignature(page.locator('[data-testid="payer-signature-pad"] canvas'));
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: /确认并生成收据|Confirm and generate receipt/i }).evaluate((button: HTMLButtonElement) => button.click());
  const signedNo = (await download).suggestedFilename().replace(/\.png$/i, '');
  await expect(page).toHaveURL(/\/receipts$/);
  const transferred = page.getByRole('row').filter({ has: page.getByRole('cell', { name: reference, exact: true }) });
  const signed = page.getByRole('row').filter({ has: page.getByRole('cell', { name: signedNo, exact: true }) });
  await expect(signed.getByTitle(/查看图片|View image/i)).toBeVisible();
  await expect(transferred).toHaveCount(0);
  await page.getByRole('button', { name: /状态筛选|Status Filter/ }).click();
  await page.getByRole('checkbox', { name: /全选状态|Select all statuses/ }).check();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /查询|Search/, exact: true }).first().click();
  await expect(transferred).toBeVisible();
  await transferred.locator('summary').click();
  await expect(transferred.getByText(signedNo, { exact: false })).toBeVisible();
});

test('admin can generate a signed receipt and return to receipt list with attached image', async ({ page, request }) => {
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);

  const suffix = uniqueSuffix('receipt-gen');
  const { orderNo, invNo } = await createCustomerAndInvoice(page, suffix);

  const previewNo = '0099999';
  let suggestionRequests = 0;
  await page.route('**/api/receipt-generator?action=next-receipt-no', route => {
    suggestionRequests += 1;
    return route.fulfill({ json: { success: true, data: { receiptNo: previewNo } } });
  });
  const prefetched = page.waitForResponse(response => response.url().endsWith('action=next-receipt-no') && response.ok());
  await page.goto('/receipts');
  await (await prefetched).finished();
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: /生成签名收据|Generate Signed Receipt/i }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel(/收据号|Receipt No\./i)).toHaveValue(previewNo);
  await dialog.getByLabel('ORDER NO').fill(orderNo);
  await dialog.getByLabel(/收款金额 USD|USD Amount/i).fill('2500');
  await expect(dialog.getByLabel('ORDER NO')).toHaveValue(orderNo);
  await expect(dialog.getByText(invNo)).toBeVisible();
  await expect(dialog.getByText('$2,500').first()).toBeVisible();
  expect(suggestionRequests).toBe(1);
  await dialog.getByRole('button', { name: /进入签名|Continue to signing/i }).click();

  const popup = await popupPromise;
  await popup.waitForURL(/\/receipt-generator\//);
  await expect(popup.getByText(/签名收据|Signed Receipt/i)).toBeVisible();
  const receiverCanvas = popup.locator('[data-testid="receiver-signature-pad"] canvas');
  const receiverBox = await receiverCanvas.boundingBox();
  expect(receiverBox?.width ?? 0).toBeGreaterThan(200);
  expect(receiverBox?.width ?? 0).toBeLessThan(700);
  expect(receiverBox?.height ?? 0).toBeGreaterThan(80);
  expect(receiverBox?.height ?? 0).toBeLessThan(260);

  const downloadPromise = popup.waitForEvent('download');
  await drawSignature(receiverCanvas);
  await drawSignature(popup.locator('[data-testid="payer-signature-pad"] canvas'));
  const finalizeButton = popup.getByRole('button', { name: /确认并生成收据|Confirm and generate receipt/i });
  await popup.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await finalizeButton.evaluate((button: HTMLButtonElement) => button.click());

  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/001\d{4}\.png$/);

  await expect.poll(() => popup.isClosed()).toBeTruthy();

  const receiptRow = page.locator('tr', { hasText: orderNo }).first();
  await expect(receiptRow).toBeVisible();
  await expect(receiptRow.getByTitle(/查看图片|View image/i)).toBeVisible();
  await expect(receiptRow.getByTitle(/继续签名|Resume signing/i)).toHaveCount(0);

  const receiptNo = (await receiptRow.locator('td').first().textContent())?.trim();
  expect(receiptNo && receiptNo !== '-').toBeTruthy();
  expect(receiptNo).not.toBe(previewNo);
});

test.describe('mobile signed receipt flow', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
  });

  test('lost opening response and offline dual signatures survive closing the mobile browser page', async ({ page: firstPage, request, context }) => {
    let page = firstPage;
    await ensureAdminInitialized(request);
    await loginAsAdmin(page);

    const suffix = uniqueSuffix('receipt-gen-mobile');
    const { orderNo, invNo } = await createCustomerAndInvoice(page, suffix);

    await page.route('**/api/receipt-generator?action=next-receipt-no', route => route.abort('timedout'));
    await page.goto('/receipts');
    await page.getByRole('button', { name: /生成签名收据|Generate Signed Receipt/i }).click();

    const dialog = page.getByRole('dialog');
    const suggestion = dialog.getByLabel(/收据号|Receipt No\./i);
    await expect(suggestion).toHaveValue('');
    await expect(suggestion).toHaveAttribute('placeholder', /提交时自动分配|Assigned automatically on submit/);
    await dialog.getByLabel('ORDER NO').fill(orderNo);
    await dialog.getByLabel(/收款金额 USD|USD Amount/i).fill('2500');
    await expect(dialog.getByText(invNo)).toBeVisible();
    let originalNo = '';
    await page.route('**/api/receipt-generator',async route => {
      const response = await route.fetch();
      originalNo = (await response.json()).data.receiptNo;
      await route.abort('failed');
    },{times:1});
    await dialog.getByRole('button', { name: /进入签名|Continue to signing/i }).click();
    await expect.poll(()=>originalNo).not.toBe('');
    await page.close();
    page = await context.newPage(); await page.goto('/receipts');
    await page.getByRole('button',{name:/生成签名收据|Generate Signed Receipt/i}).click();
    await page.getByRole('button',{name:/继续上次开单|Continue previous opening/i}).click();

    await page.waitForURL(/\/receipt-generator\//);
    await expect(page.getByText(/签名收据|Signed Receipt/i)).toBeVisible();
    await expect(page.getByTestId('mobile-orientation-hint')).toBeVisible();
    await expect(page.getByRole('button', { name: /开始收款方签名|Start receiver signature/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /开始付款方签名|Start payer signature/i })).toBeVisible();
    await expect(page.getByText(new RegExp(originalNo+' /'))).toBeVisible();
    await expect(page.getByTestId('offline-ready')).toBeVisible();
    const originalUrl = page.url();
    await context.setOffline(true);
    await expect(page.getByTestId('receiver-signature-pad')).toHaveCount(0);
    await expect(page.getByTestId('payer-signature-pad')).toHaveCount(0);

    await page.getByRole('button', { name: /开始收款方签名|Start receiver signature/i }).click();
    const receiverMode = page.getByTestId('mobile-signature-mode');
    await expect(receiverMode).toBeVisible();
    await expect(receiverMode.getByTestId('mobile-signature-watermark')).toContainText('Signature in the highlighted area');
    await expect(receiverMode.getByRole('button', { name: /全屏|Fullscreen/i })).toBeVisible();
    const receiverPad = receiverMode.locator('canvas');
    await expect.poll(() => receiverPad.evaluate((canvas: HTMLCanvasElement) => ({
      measuredScale: Math.round(canvas.width / canvas.getBoundingClientRect().width),
      penWidth: Number(canvas.getContext('2d')!.lineWidth.toFixed(1)),
    }))).toEqual({ measuredScale: 3, penWidth: 12.6 });
    await drawSignature(receiverPad);
    await receiverMode.getByRole('button', { name: /完成|Complete/i }).click();
    await expect(receiverMode).toHaveCount(0);
    await expect(page.getByText(/已签名|Signed/i).first()).toBeVisible();

    await page.getByRole('button', { name: /开始付款方签名|Start payer signature/i }).click();
    const payerMode = page.getByTestId('mobile-signature-mode');
    await expect(payerMode).toBeVisible();
    await expect(payerMode.getByRole('button', { name: /全屏|Fullscreen/i })).toBeVisible();
    await drawSignature(payerMode.locator('canvas'));
    await payerMode.getByRole('button', { name: /完成|Complete/i }).click();
    await expect(payerMode).toHaveCount(0);

    await page.getByRole('button', { name: /确认并生成收据|Confirm and generate receipt/i }).click();
    await expect(page.getByText(/待联网提交|Submit when online/)).toBeVisible();
    await expect(page.getByText(/^(已签名|Signed)$/)).toHaveCount(2);
    await page.close(); page = await context.newPage();
    await page.goto(originalUrl, {waitUntil:'domcontentloaded'});
    await expect(page.locator('body')).toContainText(originalNo+' /');
    await expect(page.getByText(/^(已签名|Signed)$/)).toHaveCount(2);
    const other = {email:suffix+'@example.invalid', password:'Fixture123!abc'};
    await context.setOffline(false);
    expect((await context.request.post('/api/auth',{data:{action:'create', role:'SALES', name:'Synthetic Sales',...other}})).ok()).toBeTruthy();
    expect((await context.request.post('/api/auth',{data:{action:'login',...other}})).ok()).toBeTruthy();
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole('button',{name:/Check again|重新查询/})).toBeVisible();
    await expect(page.getByTestId('receipt-preview-canvas')).toHaveCount(0);
    await context.setOffline(false);
    expect((await context.request.post('/api/auth',{data:{action:'login',email:process.env.PW_TEST_ADMIN_EMAIL||'admin@example.com',password:process.env.PW_TEST_ADMIN_PASSWORD||'Admin@2026!'}})).ok()).toBeTruthy();
    await page.reload();
    await expect(page.getByText(/^(已签名|Signed)$/)).toHaveCount(2);
    await page.route('**/api/receipt-generator', async route => {
      const response = await route.fetch(); expect(response.ok()).toBeTruthy(); await route.abort('failed');
    },{times:1});
    await page.getByRole('button', {name:/确认并生成收据|Confirm and generate receipt/i}).click();
    await expect(page.getByText(/提交结果待确认|Submission unconfirmed/)).toBeVisible();
    await page.getByRole('button',{name:/确认结果或重试|Check result or retry/}).click();
    await page.waitForURL(/\/receipts$/);

    const receiptRow = page.locator('tr', { hasText: orderNo }).first();
    await expect(receiptRow).toBeVisible();
    await receiptRow.locator('[data-more]').click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByTitle(/查看图片|View image/i)).toBeVisible();
    await expect(sheet.getByTitle(/继续签名|Resume signing/i)).toHaveCount(0);
    const originalRequests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/upload-image') originalRequests.push(request.url());
    });
    const previewResponse = page.waitForResponse(response =>
      new URL(response.url()).searchParams.get('action') === 'preview-image' && response.status() === 200,
    );
    await sheet.getByTitle(/查看图片|View image/i).click();
    expect((await previewResponse).headers()['content-type']).toBe('image/jpeg');
    const preview = page.getByRole('img', { name: /收据图片|Receipt image/i });
    await expect(preview).toBeVisible();
    await expect.poll(() => preview.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await expect(page.getByRole('link', { name: /查看原图|View original/i })).toHaveAttribute('href', /^\/api\/upload-image\?/);
    expect(originalRequests).toEqual([]);
  });
});

test('order relocation keeps the order number and signs for the selected buyer', async ({ page, request }) => {
  test.setTimeout(120000);
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  const suffix = uniqueSuffix('rel');
  const { mark, orderNo, invNo } = await createCustomerAndInvoice(page, suffix);
  const target = await createCustomerAndInvoice(page, suffix + 'b');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/invoices');
  await page.getByText(invNo, { exact: true }).click();
  await page.getByRole('button', {name: new RegExp(`(?:更多操作|More actions) ${orderNo}$`)}).click();
  const open = page.getByRole('button', {name: /订单转移|Order Relocation/});
  await open.click();
  const relocation = page.getByRole('dialog', {name: /订单转移|Order Relocation/});
  await expect(relocation).toBeVisible();
  const d = page.getByRole('dialog');
  await d.getByRole('button', { name: /新增转移|Transfer outstanding$/ }).click();
  await d.getByLabel(/未付转移金额|Outstanding to transfer/).fill('900');
  await d.getByPlaceholder(/搜索客户 MARK|Search MARK/).fill(target.mark);
  const buyer = d.getByLabel(/目标客户|New buyer/);
  const id = await buyer.locator('option').filter({ hasText: target.mark }).getAttribute('value');
  await buyer.selectOption(id!);
  await d.getByRole('button', {name: /预览|Preview/}).click();
  await expect(d.getByText(/2500.00 → .*1600.00/)).toBeVisible();
  await d.getByRole('button', {name:/确认生效|Confirm and apply/}).click();
  await expect(relocation).not.toBeVisible();
  await d.getByRole('button', {name: 'Close', exact: true}).click();
  await expect(d).toBeHidden();
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/receipts');
  await page.getByRole('button',{name:/生成签名收据|Generate Signed Receipt/i}).click();
  await d.getByLabel('ORDER NO').fill(orderNo);
  await d.getByLabel(/收款金额 USD|USD Amount/i).fill('100');
  await d.getByLabel(/付款客户|Paying customer/).selectOption({index:1});
  const popup = page.waitForEvent('popup');
  await d.getByRole('button',{name:/进入签名|Continue to signing/i}).click();
  const ticket = await popup;
  const select=ticket.getByLabel(/付款方签名 · 客户|Payer signature · Buyer/);
  await expect(select.locator('option:checked')).toContainText(mark);
  await select.selectOption(id!);
  await expect(select).toHaveValue(id!);
  await drawSignature(ticket.locator('[data-testid="receiver-signature-pad"] canvas'));
  await drawSignature(ticket.locator('[data-testid="payer-signature-pad"] canvas'));
  const download=ticket.waitForEvent('download');
  await ticket.getByRole('button',{name:/确认并生成收据|Confirm and generate receipt/i}).evaluate((button:HTMLButtonElement)=>button.click());
  await download;
  const list = await page.request.get('/api/receipt');
  expect(list.ok()).toBe(true);
  expect((await list.json()).data.find((r: {orderNo: string}) => r.orderNo === orderNo).balanceAfter).toBe(800);
  await page.goto('/invoices');
  await page.getByText(invNo, {exact:true}).click();
  await open.click();
  await expect(d.getByText('$900.00 / $100.00 / $800.00',{exact:true})).toBeVisible();
  await expect(d.getByText('$1600.00 / $0.00 / $1600.00',{exact:true})).toBeVisible();
});
