import { expect, test } from '@playwright/test';
import { ensureAdminInitialized, loginAsAdmin, uniqueSuffix } from './helpers/session';

test('admin can login, navigate modules, and collapse sidebar', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);

  await expect(page.getByRole('heading', { name: /收汇管理系统|Trading Ledger System/i })).toBeVisible();

  await page.getByRole('button', { name: /账单管理|Invoice Management|Invoices/i }).click();
  await expect(page).toHaveURL(/\/invoices$/);
  await expect(page.getByText(/账单管理|Invoice Management|Invoices/i).first()).toBeVisible();

  await page.getByTitle(/收起侧边栏|Collapse Sidebar/i).click();
  await expect(page.getByText('MU')).toBeVisible();

  await page.getByTitle(/展开侧边栏|Expand Sidebar/i).click();
  await page.getByRole('button', { name: /设置|Settings/i }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByText(/设置|Settings/i).first()).toBeVisible();
});

test('switching the sidebar language preserves the current Orders page and search', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  await page.goto('/orders');

  const html = page.locator('html');
  const sidebar = page.getByTestId('workspace-sidebar');
  const english = sidebar.getByRole('button', { name: 'English', exact: true });
  const chinese = sidebar.getByRole('button', { name: /^(中文|Chinese)$/ });
  const search = page.getByPlaceholder(/搜索订单号|Search ORDER/);
  await expect(html).toHaveAttribute('lang', 'zh');
  const searchValue = 'KEEP-THIS-SEARCH';
  const filteredResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/orders' && url.searchParams.get('search') === searchValue && response.ok();
  });
  await search.fill(searchValue);
  await filteredResponse;

  const nextCalls: string[] = [];
  page.on('request', (entry) => {
    const { pathname } = new URL(entry.url());
    if (pathname === '/api/orders' || pathname === '/api/locale') nextCalls.push(pathname);
  });
  await page.evaluate(() => Reflect.set(window, '__localeDocumentToken', 'alive'));

  await english.click();
  await chinese.click();
  await english.click();
  await expect(english).toHaveAttribute('aria-pressed', 'true');
  await expect(html).toHaveAttribute('lang', 'en');
  await expect(page.getByPlaceholder('Search ORDER / customer / note')).toHaveValue(searchValue);
  expect(await page.evaluate(() => Reflect.get(window, '__localeDocumentToken'))).toBe('alive');
  expect((await page.context().cookies()).find((cookie) => cookie.name === 'NEXT_LOCALE')?.value).toBe('en');
  expect(nextCalls).toEqual([]);

  const response = await page.reload();
  expect(await response?.text()).toContain('<html lang="en"');
  await expect(html).toHaveAttribute('lang', 'en');
  await expect(english).toHaveAttribute('aria-pressed', 'true');
});

test('logging into a different account never paints old customer data, including a late response', async ({ page, request }) => {
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  const suffix = uniqueSuffix('switch');
  const mark = `PRIVATE-${suffix}`;
  const email = `${suffix}@example.com`;
  const password = 'SwitchSales@2026!';
  const createSales = await page.request.post('/api/auth', {
    data: { action: 'create', name: suffix, email, password, role: 'SALES' },
  });
  expect(createSales.ok()).toBeTruthy();
  const createCustomer = await page.request.post('/api/customer', {
    data: { action: 'create', mark, orderName: mark, name: mark, phone: '621210253', city: 'Conakry' },
  });
  expect(createCustomer.ok()).toBeTruthy();

  const sidebar = page.getByTestId('workspace-sidebar');
  await sidebar.getByTestId('sidebar-nav-customers').click();
  await expect(page).toHaveURL(/\/customers$/);
  await expect(page.getByText(mark, { exact: true }).first()).toBeVisible();
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const queryReady = Promise.withResolvers<void>();
  const releaseLate = Promise.withResolvers<void>();
  const lateFinished = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/customer' && url.searchParams.get('search') === mark, async route => {
    const response = await route.fetch();
    expect(await response.text()).toContain(mark);
    queryReady.resolve();
    await releaseLate.promise;
    await route.fulfill({ response });
    lateFinished.resolve();
  });
  const search = page.getByPlaceholder(/(?:搜索|Search) mark\/order_name/);
  await search.fill(mark);
  await search.press('Enter');
  await queryReady.promise;

  await sidebar.getByRole('button', { name: /退出|log out|logout/i }).click();
  const emailField = page.locator('#ledger-login-email-field');
  await expect(emailField).toBeVisible();
  await page.evaluate((oldMark) => {
    const state = { sawOld: false };
    Reflect.set(window, '__sessionSwitch', state);
    new MutationObserver(() => {
      if (document.querySelector('main')?.textContent?.includes(oldMark)) state.sawOld = true;
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, mark);
  await emailField.fill(email);
  await page.locator('#ledger-login-passcode-field').fill(password);
  await page.getByRole('button', { name: /登录|log in|login/i }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await sidebar.getByTestId('sidebar-nav-customers').click();
  await expect(page).toHaveURL(/\/customers$/);
  await expect(search).toHaveValue('');
  releaseLate.resolve();
  await lateFinished.promise;
  await expect(page.getByText(mark, { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, '__sessionSwitch'))).toEqual({ sawOld: false });
  expect(pageErrors).toEqual([]);
});

test('third site is independent of Cont, factories stay collaboration-only',async ({page,request})=>{
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  const username=uniqueSuffix('simple');
  const created=await page.request.post('/api/auth',{data:{action:'create',role:'USER',email:username,name:username,
    password:uniqueSuffix('initial'),ledgerAccess:false,contAccess:true}});
  expect(created.ok()).toBeTruthy();
  await page.goto('/settings');
  await page.getByRole('button', { name: /用户管理|User Management/ }).click();
  const row=page.getByRole('row').filter({hasText:username});
  await expect(row).toHaveCount(1);
  await row.getByRole('button',{name:/权限|Access/}).click();
  const dialog=page.getByRole('dialog');
  const explicit=dialog.getByRole('checkbox',{name:/独立协作权限|Independent collaboration/});
  await expect(explicit).not.toBeChecked();
  await dialog.getByRole('checkbox',{name:'MuCont',exact:true}).uncheck();
  await expect(dialog.getByRole('button',{name:/预览|Preview/})).toBeDisabled();
  await explicit.check();
  await dialog.getByRole('button',{name:/预览|Preview/}).click();
  await dialog.getByRole('button',{name:/确认保存|Confirm save/}).click();
  await expect(dialog).toBeHidden();
  await expect(row.getByRole('button',{name:/权限|Access/})).toHaveText(/^(权限|Access) · (协作|Collab)$/);
  await page.getByRole('button',{name:/创建用户|Create User/}).click();
  await dialog.getByRole('combobox').first().selectOption('USER');
  await dialog.getByRole('checkbox',{name:/外部工厂|External factory/}).check();
  await expect(explicit).toBeChecked();
  for(const site of ['MuLedger','MuCont']){
    const control=dialog.getByRole('checkbox',{name:site,exact:true});
    await expect(control).toBeDisabled();
    await expect(control).not.toBeChecked();
  }
});
