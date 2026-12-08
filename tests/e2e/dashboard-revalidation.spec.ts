import { expect, test } from '@playwright/test';
import { ensureAdminInitialized, loginAsAdmin } from './helpers/session';

test('dashboard validates cached accounts receivable again on visibility and manual refresh', async ({ page, request }) => {
  await ensureAdminInitialized(request);
  const isSummary = (url: URL) => url.pathname === '/api/dashboard' && url.searchParams.get('action') === 'summary';
  const initialSummary = page.waitForResponse(response => isSummary(new URL(response.url())) && response.ok());
  await loginAsAdmin(page);
  expect((await (await initialSummary).json()).success).toBe(true);
  const refresh = page.getByRole('button', { name: /刷新仪表盘|Refresh Dashboard/i });
  await expect(refresh).toBeVisible();
  await page.evaluate(() => { document.documentElement.dataset.dashboardTest = 'same-document'; });

  const refreshed = page.waitForResponse(response => isSummary(new URL(response.url())) && response.ok());
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const { data } = await (await refreshed).json();
  expect(data.outstandingTotals).toEqual({
    released: expect.any(Number), inTransit: expect.any(Number),
  });
  const cents = (amounts: number[]) => amounts.reduce((sum, amount) => sum + Math.round(amount * 100), 0);
  expect(cents(data.releasedInvoices.map((item: { outstanding: number }) => item.outstanding)))
    .toBe(cents(data.customerOutstanding.map((item: { statusSubtotals: { released: number } }) => item.statusSubtotals.released)));
  await expect(page.locator('html')).toHaveAttribute('data-dashboard-test', 'same-document');

  const clicked = page.waitForResponse(response => isSummary(new URL(response.url())) && response.ok());
  await refresh.click();
  await clicked;
});
