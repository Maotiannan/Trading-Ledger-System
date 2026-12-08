import { expect, test } from '@playwright/test';
import { ensureAdminInitialized, loginAsAdmin } from './helpers/session';

const menuName = /打开导航|Open navigation/;
const followScreen = /跟随屏幕自动适配|Follow screen size/;
const compactLanguage = /切换到英文|Switch to English|切换到中文|Switch to Chinese/;

test('phone drawer supports keyboard dismissal, restores focus and closes on navigation', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  const trigger = page.getByRole('button', { name: menuName });
  const drawer = page.getByRole('dialog', { name: /工作区导航|Workspace navigation/ });
  await expect(page.getByTestId('workspace-sidebar')).toBeHidden();
  await expect(page.getByTestId('workspace-mobile-bar').getByRole('button', { name: compactLanguage })).toBeVisible();
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(drawer).toBeVisible();
  expect(await drawer.evaluate(el => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  const receipts = drawer.getByTestId('sidebar-nav-receipts');
  await receipts.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/receipts$/);
  await expect(drawer).toBeHidden();
});

test('desktop navigation respects screen defaults, local override, language and reset', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  const sidebar = page.getByTestId('workspace-sidebar');
  await expect(sidebar).toHaveAttribute('data-nav-mode', 'collapsed');
  const toggleLanguage = sidebar.getByRole('button', { name: compactLanguage });
  const html = page.locator('html');
  const beforeLanguage = await html.getAttribute('lang');
  await toggleLanguage.click();
  await expect(html).not.toHaveAttribute('lang', beforeLanguage!);

  await sidebar.getByRole('button', { name: /展开侧边栏|Expand Sidebar/ }).click();
  await expect(sidebar).toHaveAttribute('data-nav-mode', 'expanded');
  await page.reload();
  await expect(sidebar).toHaveAttribute('data-nav-mode', 'expanded');
  await sidebar.getByRole('button', { name: followScreen }).click();
  await expect(sidebar).toHaveAttribute('data-nav-mode', 'collapsed');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(sidebar).toHaveAttribute('data-nav-mode', 'expanded');
  await page.setViewportSize({ width: 1439, height: 900 });
  await expect(sidebar).toHaveAttribute('data-nav-mode', 'collapsed');
});

test('workspace fits six viewports and retains filters across widths and sidebar changes', async ({ page, request, baseURL }) => {
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  await page.context().addCookies([{ url: baseURL!, name: 'NEXT_LOCALE', value: 'en' }]);
  await page.route('**/api/dashboard?action=summary', async route => {
    const response = await route.fetch();
    const result = await response.json();
    await route.fulfill({ response, json: { ...result, data: {
      ...result.data, unpaidTotal: 2053086.47, pendingReceipts: 17, pendingReceiptsAmount: 765432.10,
      releasedInvoices: [], customerOutstanding: [],
      outstandingTotals: { released: 1287654.32, inTransit: 765432.15 },
    } } });
  });
  await page.reload();
  const totals = page.getByText('Released Total: $1,287,654.32', { exact: true });
  await expect(totals).toBeVisible();
  const sidebar = page.getByTestId('workspace-sidebar');
  for (const [width, height] of [[1366,768], [1280,720], [1280,600], [1024,768], [390,844], [1600,900]]) {
    await page.setViewportSize({ width, height });
    if (width < 768) await expect(sidebar).toBeHidden();
    else await expect(sidebar).toHaveAttribute('data-nav-mode', width < 1440 ? 'collapsed' : 'expanded');
    expect(await page.locator('main').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await totals.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const card = totals.locator('xpath=ancestor::*[@data-slot="card"]');
    expect((await card.locator('[data-slot="card-content"]').boundingBox())!.height).toBeLessThan(520);
  }

  for (const [path, prefix] of [['receipts', 'receipt'], ['details', 'detail'], ['swifts', 'swift']]) {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto('/' + path);
    const search = page.getByPlaceholder(/^Search (receipt|mark|sender)/).filter({ visible: true });
    const start = page.getByLabel('Start date', { exact: true });
    await start.fill('2026-01-15');
    await search.fill('KEEP-FILTER');
    const status = page.getByRole('button', { name: 'Status Filter', exact: true });
    await status.click();
    const choice = page.locator('input[data-status]').first();
    await expect(choice).toBeVisible();
    const prior = await choice.isChecked();
    await choice.click();
    await page.keyboard.press('Escape');

    for (const width of [1280, 1366, 1024]) {
      await page.setViewportSize({ width, height: 720 });
      await expect(start).toHaveValue('2026-01-15');
      expect((await start.boundingBox())!.width).toBeGreaterThanOrEqual(140);
      expect(await start.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const card = el.closest('[data-slot="card"]')!.getBoundingClientRect();
        return rect.left >= card.left && rect.right <= card.right;
      })).toBe(true);
    }

    await sidebar.getByRole('button', { name: 'Expand Sidebar' }).click();
    await expect(start).toHaveValue('2026-01-15');
    await sidebar.getByRole('button', { name: 'Follow screen size' }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId(prefix + '-mobile-filter-bar').getByRole('button', { name: 'Filters' }).click();
    await expect(start).toHaveValue('2026-01-15');
    await expect(search).toHaveValue('KEEP-FILTER');
    await status.click();
    expect(await choice.isChecked()).toBe(!prior);
    await page.keyboard.press('Escape');
  }
});
