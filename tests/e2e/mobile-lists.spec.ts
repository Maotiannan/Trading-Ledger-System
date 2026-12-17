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
      balanceAfter:7500, payer:'Barry '+suffix, createdAt:date, status:'SR_Received', needsCustomerFix:i===8,
      imageUrl:'/upload/images/synthetic.jpg'},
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
      if (endpoint === 'receipt' && new URL(route.request().url()).searchParams.get('action') === 'preview-image') {
        return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"/>' });
      }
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
      if (section==='receipt' && width<1280) {
        const more = first.locator('[data-more]');
        await expect(more).toHaveText('');
        await expect(more).toHaveAccessibleName(/更多操作|More actions/);
        const rect = (await more.boundingBox())!;
        const row = (await first.boundingBox())!;
        expect(rect.width).toBeGreaterThanOrEqual(44);
        expect(rect.height).toBeGreaterThanOrEqual(44);
        expect(row.x + row.width - rect.x - rect.width).toBeLessThanOrEqual(12);
        expect(row.y + row.height - rect.y - rect.height).toBeLessThanOrEqual(8);
        expect(await first.innerText()).not.toMatch(/Barry|MK10/);
        await expect(first.locator('time')).toHaveCSS('font-size', '12px');
        await expect(first.getByText(language==='zh'?'已登记收款':'Receipt recorded', {exact:true}).last()).toBeVisible();
      }
      if (section==='orders' && width<1280) {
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
    for (const field of section==='invoice' ? ['INV-10','7,500','2026'] : section==='orders' ? ['PPM-10','Barry','5,000','2026'] : ['0010010','PPM-10','7,500','2026']) {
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
    const details = section==='receipt' ? page.getByRole('dialog') : first;
    await expect(details.getByText(section==='invoice'?'PPM-10':section==='orders'?'Note 10':language==='zh'?'修改收据':'Edit receipt',{exact:true})).toBeVisible();
    await expect(details.getByRole('button',{name:/删除|Delete|Request deletion/i}).first()).toBeVisible();
    if (section==='receipt') {
      await expect(details.getByText('MK10')).toBeVisible();
      await expect(details.getByText('Barry 10')).toBeVisible();
      await expect.poll(async () => Math.round((await details.boundingBox())!.y + (await details.boundingBox())!.height)).toBe(844);
      await page.screenshot({path:info.outputPath('receipt-sheet.png')});
      await page.keyboard.press('Escape');
      await expect(details).toBeHidden();
      await expect(button).toBeFocused();
      await button.click();
      await details.getByRole('button', { name: /查看图片|View image/ }).click();
      const preview = page.getByRole('dialog', { name: /收据图片|Receipt image/i });
      await expect(preview.getByRole('img')).toBeVisible();
      await expect(preview.getByRole('link', { name: /查看原图|View original/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(preview).toBeHidden();
    }
    for (const width of [320, 768, 1440, 390]) {
      await page.setViewportSize({width,height:844});
      await expect(page.locator('main input[placeholder]:visible').first()).toHaveValue('PPM');
      await expect(first.locator('table, [data-more]').first()).toBeAttached();
      expect(await page.locator('main').evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    }
    await expect(button).toBeInViewport();
    await expect(button).toHaveAttribute('aria-expanded',section==='receipt'?'false':'true');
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

test('approval card includes relocations and opens the five inbox sections', async ({ page, baseURL }, info) => {
  await page.context().addCookies([{url:baseURL!, name:'NEXT_LOCALE', value:'zh'}]);
  await page.setViewportSize({width:390, height:844});
  const preview = { kind:'PART', orderNo:'DEMO-07', invoiceNo:'INV-10', originalMark:'ALFA', targetMark:'BETA',
    amount:'500.00', paid:'200.00', due:'800.00', before:'800.00', after:'300.00',
    targetBefore:'0.00', targetAfter:'500.00', receipts:[], returned:'0.00' };
  let pending = true;
  await page.route('**/api/**', route => {
    const req = route.request();
    const endpoint = new URL(req.url()).pathname.slice(5);
    let data: unknown = [];
    if (endpoint==='auth') data = {id:'fixture', role:'ADMIN', level:2, name:'Admin', email:'fixture@example.com'};
    if (endpoint==='dashboard') data = { invoiceCount:12, unpaidTotal:3400, pendingReceipts:3, pendingReceiptsAmount:1200,
      waitingSwift:1, pendingDeletion:Number(pending), pendingRelocations:Number(pending), recentReceipts:[], recentDetails:[] };
    if (endpoint==='order-relocation' && req.method()==='POST') {
      expect(req.postDataJSON()).toEqual({action:'approve',requestId:'request-1'});
      pending = false;
      data = {status:'APPLIED'};
    } else if (endpoint==='order-relocation' && pending) {
      data = [{requestId:'request-1', preview, createdAt:date, requester:'Demo', note:'客户确认', canReview:true, changed:false}];
    }
    return route.fulfill({json:{success:true,data}});
  });
  await page.goto('/dashboard');
  const card = page.getByRole('link', { name:/待审批 1 其中订单转移 1 笔/ });
  await expect(card).toBeVisible();
  await page.screenshot({path:info.outputPath('dashboard.png')});
  await card.click();
  const main = page.locator('main');
  const header = main.getByRole('button',{name:/订单转移审批/});
  await expect(header).toHaveAttribute('aria-expanded','true');
  await expect(main.getByRole('heading',{level:3})).toHaveCount(5);
  await expect(main.getByText(/ALFA → BETA/)).toBeVisible();
  await expect(main.getByRole('button',{name:'删除申请 0'})).toHaveAttribute('aria-expanded','false');
  for (const width of [390,320,1440,390]) {
    await page.setViewportSize({width,height:844});
    await expect(main.getByRole('button',{name:'批准'})).toBeVisible();
    expect(await main.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    await page.screenshot({path:info.outputPath('approval-'+width+'.png')});
  }
  await main.getByRole('button',{name:'批准'}).click();
  await expect(header).toHaveAttribute('aria-expanded','false');
  await expect(header).toHaveText('订单转移审批0');
  await page.goBack();
  await expect(page.getByRole('link',{ name:/待审批 0 其中订单转移 0 笔/ })).toBeVisible();
});
