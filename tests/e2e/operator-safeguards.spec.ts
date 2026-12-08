import { expect, test } from '@playwright/test';
import { ensureAdminInitialized, loginAsAdmin, uniqueSuffix } from './helpers/session';

test('receipt entry warns before unmatched posting and translates list options', async ({ page, request }) => {
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  await page.goto('/receipts');
  await page.getByRole('button', { name: /^(English|切换到英文|Switch to English)$/ }).click();
  await page.getByRole('button', { name: 'Status Filter' }).click();
  await expect(page.getByRole('checkbox', { name: 'Pending signature' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Fully transferred' })).not.toBeChecked();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Create Directly' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('Order No. (orderNo)').fill(uniqueSuffix('unmatched') + '-01');
  const hint = dialog.getByText(/receipt will go to the unmatched pool/);
  await expect(hint).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();
  await dialog.getByRole('checkbox', { name: 'Deposit' }).check();
  await expect(hint).toBeHidden();
});

test('resets a managed account from a masked dialog', async ({ page, request }) => {
  await ensureAdminInitialized(request);
  await loginAsAdmin(page);
  const email = uniqueSuffix('operator-reset') + '@example.com';
  const created = await page.request.post('/api/auth', { data: {
    action: 'create', email, name: 'Isolated operator', role: 'USER', password: 'OldFixture@2026!',
  } });
  expect(created.ok()).toBeTruthy();
  const userId = (await created.json()).data.id;
  await page.goto('/settings');
  await page.getByRole('button', { name: /用户管理|User Management/ }).click();
  await page.getByRole('row').filter({ hasText: email }).getByTitle(/重置密码|Reset password/).click();
  const dialog = page.getByRole('dialog');
  const field = dialog.getByLabel(/新密码|New password/);
  const submit = dialog.getByRole('button', { name: /^(重置密码|Reset password)$/ });
  await expect(dialog.getByText(email)).toBeVisible();
  await expect(field).toHaveAttribute('type', 'password');
  await field.fill('short');
  await expect(submit).toBeDisabled();
  await field.fill('NewFixture@2026!');
  page.once('dialog', async prompt => {
    expect(prompt.type()).toBe('alert');
    await prompt.accept();
  });
  const finished = page.waitForResponse(response => {
    const req = response.request();
    return new URL(response.url()).pathname === '/api/auth' && req.method() === 'POST'
      && req.postDataJSON()?.action === 'reset-password';
  });
  await submit.click();
  expect((await finished).ok()).toBeTruthy();
  await expect(dialog).toBeHidden();
  const login = await request.post('/api/auth', { data: { action: 'login', email, password: 'NewFixture@2026!' } });
  expect(login.ok()).toBeTruthy();
  expect((await login.json()).data.id).toBe(userId);
});
