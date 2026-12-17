import { expect, test } from '@playwright/test';

const sizes = [[390,844],[320,640],[360,800],[430,932],[540,720],[720,900],[768,1024],[820,1180],[844,390],[1024,768],[1280,600],[1440,900],[390,844]];
const date = '2026-06-15T12:00:00Z';
const rows = Array.from({length: 12}, (_, i) => {
  const suffix = i === 8 ? 'LONG'.repeat(30) : String(i+10);
  const order = { id: 'row'+i, orderNo: 'PPM-'+suffix, customerMark: 'MK'+suffix, customerName: 'Barry '+suffix,
    status:'Confirmed', confirmedAt: date, piCurrency:'USD', piOfficialAmount:12500, amount:12500, orderBalance:7500,
    piStatus:true, piCreatedAt:date, depositAmount:5000, remark:'Note '+suffix, systemNote:'System '+suffix,
    canEdit:true, canEditAdminFields:true, canDelete:true, sourceConflict:i===8 };
  return {
    orders: order,
    invoice: {id:order.id,invNo:'INV-'+suffix, invAmount:12500, invBalance:7500, orders:[order], deleteRevision:i%2 ? undefined : 'fixture',
      source:i%2 ? {metadataStale:i===9, canDownloadBillOfLading:true, canResync:true} : null, shipDate:date, releaseDate:date},
    receipt: {id:order.id,receiptNo:'00100'+suffix, orderNo:order.orderNo, customerMark:order.customerMark, usd:12500,
      balanceAfter:7500, payer:'Barry '+suffix, createdAt:date, status:'SR_Received', needsCustomerFix:i===8},
  };
});

for (const language of ['zh','en']) for (const section of ['invoice','orders','receipt'] as const) {
  test('compact ledger '+language+' '+section, async ({ page, baseURL }, info) => {
    test.setTimeout(120000);
    let requests = 0;
    const invoiceWrites: unknown[] = [];
    await page.context().addCookies([{url:baseURL!,name:'NEXT_LOCALE',value:language}]);
    await page.route('**/api/**', route => {
      const endpoint = new URL(route.request().url()).pathname.slice(5);
      if (endpoint === 'invoice' && route.request().method() !== 'GET') {
        const body = route.request().postDataJSON();
        invoiceWrites.push(body ?? route.request().method());
        if (route.request().method() === 'PUT' && body?.action === 'previewDelete') {
          return route.fulfill({json:{success:true,data:{
            returnRevision:'a'.repeat(64), depositReturnAmount:'3500.25', unassociatedReturnAmount:'1499.75',
          }}});
        }
        return route.fulfill({status:409,json:{success:false}});
      }
      if (endpoint === section) requests++;
      const data = endpoint === 'auth' && route.request().postDataJSON()?.action === 'me'
        ? {id:'fixture',role:'ADMIN',level:2,name:'Admin',email:'fixture@example.com'}
        : endpoint === section ? rows.map(r=>r[section]) : [];
      return route.fulfill({json:{success:true,data}});
    });
    await page.setViewportSize({width:390,height:844});
    await page.goto('/'+(section==='orders' ? section : section+'s'));
    const records = page.locator('main [data-record]');
    const first = records.first();
    await expect(first).toBeVisible();
    const count = requests;
    for (const [width,height] of sizes) {
      await page.setViewportSize({width,height});
      await page.evaluate(async () => { await document.fonts.ready; await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))); });
      const metrics = await records.evaluateAll(els => {
        const main = document.querySelector('main')!;
        const visible = els.map(el=>el.getBoundingClientRect()).filter(b=>b.top>=main.getBoundingClientRect().top && b.bottom<=innerHeight);
        return {
          complete:visible.length, top:els[0].getBoundingClientRect().top, height:els[0].getBoundingClientRect().height,
          overflow:Math.max(document.documentElement.scrollWidth-document.documentElement.clientWidth,main.scrollWidth-main.clientWidth,...Array.from(main.querySelectorAll('[data-slot=table-container]'), el=>el.scrollWidth-el.clientWidth)),
          clipped:els.flatMap(el=>Array.from(el.querySelectorAll('td,button,span,div')).filter(x=>x.clientWidth>1 && x.scrollWidth>x.clientWidth+1).map(x=>x.outerHTML.slice(0,80))).slice(0,4),
        };
      });
      console.log(section,width,JSON.stringify(metrics));
      if ([390,768,844,1024,1440].includes(width)) await page.screenshot({path:info.outputPath(section+'-'+width+'.png')});
      expect.soft(metrics.overflow).toBe(0);
      expect.soft(metrics.clipped).toEqual([]);
      if (language==='zh' && width===390) expect.soft(metrics.complete).toBeGreaterThanOrEqual(section==='invoice'?5:6);
      if (language==='zh' && width===844) expect.soft(metrics.complete).toBeGreaterThanOrEqual(3);
      if (language==='zh' && width===1024) expect.soft(metrics.complete).toBeGreaterThanOrEqual(section==='invoice'?6:7);
      expect.soft(await first.innerText()).toContain('12,500');
      if (section!=='invoice' && width<1280) {
        const lines = await first.locator('[data-more]').evaluate(button => {
          const range = document.createRange();
          range.selectNodeContents(button);
          return range.getClientRects().length;
        });
        expect(lines).toBe(1);
      }
      if (section!=='invoice') expect.soft(await first.evaluate(el=>getComputedStyle(el).display)).toBe(width>=1280?'table-row':'grid');
    }
    expect(requests).toBe(count);
    const primary = await first.innerText();
    for (const field of section==='invoice' ? ['INV-10','7,500','2026'] : section==='orders' ? ['PPM-10','Barry','5,000','2026'] : ['0010010','PPM-10','Barry','7,500','2026']) {
      expect(primary).toContain(field);
    }
    const search = page.locator('main input[placeholder]:visible').first();
    await search.fill('PPM');
    if (section !== 'receipt') await expect.poll(()=>requests).toBeGreaterThan(count);
    const callsAfterSearch = requests;
    await expect(first).toContainText('12,500');
    if (section==='orders') await expect(first.getByRole('checkbox')).toBeChecked();
    const button = first.locator(section==='invoice'?'button[aria-expanded]:not([aria-haspopup])':'[data-more]');
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(36);
    await button.focus();
    await button.press('Enter');
    await expect(button).toHaveAttribute('aria-expanded','true');
    await expect(first.getByText(section==='invoice'?'PPM-10':section==='orders'?'Note 10':language==='zh'?'修改收据':'Edit receipt',{exact:true})).toBeVisible();
    await expect(first.getByRole('button',{name:/删除|Delete|Request deletion/i}).first()).toBeVisible();
    for (const width of [320, 768, 1440, 390]) {
      await page.setViewportSize({width,height:844});
      await expect(page.locator('main input[placeholder]:visible').first()).toHaveValue('PPM');
      await expect(first.locator('table, [data-more]').first()).toBeAttached();
      expect(await page.locator('main').evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    }
    await expect(button).toBeInViewport();
    await expect(button).toHaveAttribute('aria-expanded','true');
    expect(requests).toBe(callsAfterSearch);
    if (section==='orders') await expect(first.getByRole('checkbox')).toBeChecked();
    if (section==='invoice') {
      const removeRow = first.getByRole('button',{name:/删除订单 PPM-10|Delete order PPM-10/});
      const removeInvoice = first.getByRole('button',{name:/删除整张账单 INV-10|Delete entire invoice INV-10/});
      for (const control of [first.getByRole('button',{name:/^(编辑|Edit)$/}),removeRow]) {
        await expect(control).toHaveText('');
        await expect(control.locator('svg')).toHaveCSS('width','18px');
      }
      for (const control of [removeRow,removeInvoice]) {
        const prompt = page.waitForEvent('dialog').then(async d => { await d.dismiss(); return d.message(); });
        await control.click();
        const message = await prompt;
        expect(message).toContain('INV-10');
        expect(message).toContain('USD 3500.25');
        expect(message).toContain('USD 1499.75');
        await expect(button).toHaveAttribute('aria-expanded','true');
      }
      expect(requests).toBe(callsAfterSearch);
      await first.getByRole('button',{name:/编辑日期|Edit Dates/}).click();
      await expect(button).toHaveAttribute('aria-expanded','true');
      expect(invoiceWrites).toEqual([
        {action:'previewDelete',orderId:'row0',revision:'fixture'},
        {action:'previewDelete',invoiceId:'row0',revision:'fixture'},
      ]);
    }
    if (section==='receipt') {
      await page.setViewportSize({width:844,height:390});
      await page.getByTestId('receipt-mobile-filter-bar').getByRole('button',{name:/筛选|Filters/}).click();
      const dateInput=page.getByLabel(/开始日期|Start date/);
      await dateInput.fill('2026-06-01');
      await page.setViewportSize({width:390,height:844});
      await expect(dateInput).toHaveValue('2026-06-01');
    }
  });
}
