import { expect, test } from '@playwright/test';
import { ensureAdminInitialized, loginAsAdmin } from './helpers/session';

test('admin can login, navigate modules, and collapse sidebar', async ({ page, request }) => {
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
