import { test, expect } from '@playwright/test';

for (const javaScriptEnabled of [false, true]) {
  test.describe('staff sign-in JS=' + javaScriptEnabled, () => {
    test.use({ javaScriptEnabled });
    test('posts credentials without URL parameters and preserves the PKCE attempt', async ({ page }) => {
      const fields = {
        client_id:'mucont',state:'synthetic-state-0123456789',code_challenge_method:'S256',code_challenge:'A'.repeat(43),
      };
      const query=new URLSearchParams(fields);
      const urls:string[]=[];
      page.on('request',request=>urls.push(request.url()));
      await page.route('**/api/staff/login',route=>route.fulfill({status:200,body:'ok'}));
      await page.goto('/staff/login?'+query);
      await expect(page.locator('form')).toHaveAttribute('method','post');
      await page.locator('[name=email]').fill('fixture@example.test');
      await page.locator('[name=password]').fill('synthetic-only-123');
      const pending=page.waitForRequest(request=>new URL(request.url()).pathname==='/api/staff/login');
      await page.locator('form button').click();
      const request=await pending;
      expect(request.method()).toBe('POST');
      expect(new URL(request.url()).search).toBe('');
      expect(Object.fromEntries(new URLSearchParams(request.postData()??''))).toMatchObject(fields);
      expect(urls.some(url=>url.includes('password=')||url.includes('synthetic-only-123'))).toBe(false);
    });
  });
}

for (const javaScriptEnabled of [false,true]) {
  test.describe('staff password JS='+javaScriptEnabled,()=>{
    test.use({javaScriptEnabled});
    test('uses the native password endpoint without a query string',async({page})=>{
      await page.route('**/api/staff/password',route=>route.fulfill({status:303,headers:{Location:'/staff/password?done=1'}}));
      await page.goto('/staff/password');
      await page.locator('[name=oldPassword]').fill('old-synthetic');
      await page.locator('[name=newPassword]').fill('new-synthetic');
      const sent=page.waitForRequest(req=>new URL(req.url()).pathname==='/api/staff/password');
      await page.locator('form button').click();
      const req=await sent;
      expect(req.method()).toBe('POST');
      expect(new URL(req.url()).search).toBe('');
      expect(req.headers()['content-type']).toContain('application/x-www-form-urlencoded');
      await expect(page.getByRole('status').first()).toBeVisible();
    });
  });
}
