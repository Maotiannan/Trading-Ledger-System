import { expect, test } from '@playwright/test';
import { ensureAdminInitialized, loginAsAdmin, uniqueSuffix } from './helpers/session';

test('Finance: scoped preview, confirmation, reset, mobile translation and API authorization', async ({
  page,
  request,
}) => {
  await ensureAdminInitialized(request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAsAdmin(page);
  const username = uniqueSuffix('branch');
  const password = 'LedgerTest@1234';
  const create = async (role: string, name: string, parentId?: string) => {
    const r = await page.request.post('/api/auth', {
      data: { action: 'create', name, email: name + '@example.test', password, role, parentId },
    });
    expect(r.ok()).toBeTruthy();
    return (await r.json()).data.id as string;
  };
  const branchId = await create('ADMIN', username);
  const child = uniqueSuffix('operator');
  await create('USER', child, branchId);
  await page.goto('/settings');
  await page.getByRole('button', { name: /^(财务|Finance)$/ }).click();
  const form = page.getByTestId('settlement-settings');
  const min = form.getByRole('spinbutton').first();
  const max = form.getByRole('spinbutton').last();
  const preview = form.getByRole('button', { name: /预览影响|Preview impact/ });
  await form.getByRole('combobox').selectOption({ label: username });
  await expect(min).toHaveValue('-5.00');
  await expect(max).toHaveValue('5.00');
  await min.fill('-40.01');
  await expect(preview).toBeDisabled();
  await min.fill('-10');
  await max.fill('1.001');
  await expect(preview).toBeDisabled();
  await max.fill('1');
  await preview.click();
  await expect(form.getByText(/预计新增结清|New adjustments/)).toBeVisible();
  const confirm = form.getByRole('button', { name: /确认保存|Confirm save/ });
  await max.fill('2');
  await expect(confirm).toHaveCount(0);
  await max.fill('1');
  await preview.click();
  await confirm.click();
  await expect(form.getByText(/分支独立设置|Branch override/)).toBeVisible();
  await expect(min).toHaveValue('-10.00');
  await expect(max).toHaveValue('1.00');
  await form.locator('summary').click();
  await expect(form.locator('details')).toContainText('[-10.00, 1.00]');
  if (process.env.SETTLEMENT_SCREENSHOTS) await form.screenshot({ path: 'out/check/finance-desktop.png' });
  const login = await request.post('/api/auth', {
    data: { action: 'login', email: child + '@example.test', password },
  });
  expect(login.ok()).toBeTruthy();
  const settings = await (await request.get('/api/settings?view=settlement')).json();
  expect(settings.data).toMatchObject({
    canEdit: false,
    history: [],
    rows: [{ id: branchId, limits: { minimum: -10, maximum: 1 } }],
  });
  const denied = await request.post('/api/settings', {
    data: { action: 'settlement-preview', branchId, minimum: -10, maximum: 5 },
  });
  expect(denied.status()).toBe(403);
  await page.getByTestId('workspace-sidebar').getByRole('button', { name: 'English', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await form.getByRole('button', { name: 'Restore inherited limits' }).click();
  await expect(form.getByText(/New adjustments/)).toBeVisible();
  for (const width of [320, 390, 768, 1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(confirm).toBeVisible();
    expect(
      await form.evaluate(
        (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth,
      ),
    ).toBeTruthy();
  }
  if (process.env.SETTLEMENT_SCREENSHOTS) await form.screenshot({ path: 'out/check/finance-mobile.png' });
  await confirm.click();
  await expect(form.locator('span').filter({ hasText: /^Global default$/ })).toBeVisible();
  await expect(min).toHaveValue('-5.00');
  await expect(max).toHaveValue('5.00');
  await expect(form.getByRole('button', { name: 'Restore inherited limits' })).toHaveCount(0);
});
