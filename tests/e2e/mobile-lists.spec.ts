import { expect, test } from '@playwright/test';

const sizes = [[390,844],[320,640],[360,800],[430,932],[540,720],[720,900],[768,1024],[820,1180],[844,390],[1024,768],[1280,600],[1440,900],[390,844]];
const date = '2026-06-15T12:00:00Z';
const rows = Array.from({length: 12}, (_, i) => {
  const suffix = i === 8 ? 'LONG'.repeat(30) : String(i+10);
  const order = { id: 'row'+i, orderNo: 'PPM-'+suffix, customerId:'customer'+i, customerMark: 'MK'+suffix, customerName: 'Barry '+suffix,
    status:'Confirmed', confirmedAt: date, piCurrency:'USD', piOfficialAmount:12500, amount:12500, orderBalance:7500,
    piStatus:true, piCreatedAt:date, depositAmount:5000, remark:'Note '+suffix, systemNote:'System '+suffix,
    canEdit:true, canEditAdminFields:true, canDelete:true, sourceConflict:i===8 };
  return {
    orders: order,
    invoice: {id:order.id,invNo:'INV-'+suffix, invAmount:12500, invBalance:7500, orders:[order], deleteRevision:i%2 ? undefined : 'fixture',
      alias:i===1?'Jet':null, estimatedArrivalDate:date,
      source:i%2 ? {containerNo:i===1?'BOXU1234567':null,metadataStale:i===9, canDownloadBillOfLading:true, canResync:true} : null, shipDate:date, releaseDate:date},
    receipt: {id:order.id,receiptNo:'00100'+suffix, orderNo:order.orderNo, customerMark:order.customerMark, usd:12500,
      returnedDeposits:i===9?[{amount:'3000.00',transferred:'500.00',orders:['APPLIED-01']}]:undefined,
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
      if (endpoint === 'order-relocation' && route.request().method() === 'GET' && new URL(route.request().url()).searchParams.get('orderId')==='row0') {
        return route.fulfill({json:{success:true,data:{
          invoiceNo:'INV-10', orderNo:'PPM-10', originalMark:'MK10', amount:'12500.00', paid:'5000.00', due:'7500.00',
          shares:[{customerId:'customer0', mark:'MK10', amount:'12500.00', paid:'5000.00', due:'7500.00'}],
          receipts:[], unassigned:[], history:[],
        }}});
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
      if (width===390) expect.soft(metrics.complete).toBeGreaterThanOrEqual(section==='receipt'?6:7);
      if (width===844) expect.soft(metrics.complete).toBeGreaterThanOrEqual(3);
      if (language==='zh' && width===1024) expect.soft(metrics.complete).toBeGreaterThanOrEqual(section==='invoice'?6:7);
      expect.soft(await first.innerText()).toContain('12,500');
      if (width<1280) {
        const more = first.locator('[data-more]');
        await expect(more).toHaveText('');
        await expect(more).toHaveAccessibleName(/更多操作|More actions/);
        const rect = (await more.boundingBox())!;
        const row = (await first.boundingBox())!;
        expect(rect.width).toBeGreaterThanOrEqual(44);
        expect(rect.height).toBeGreaterThanOrEqual(44);
        expect(row.x + row.width - rect.x - rect.width).toBeLessThanOrEqual(12);
        expect(row.y + row.height - rect.y - rect.height).toBeLessThanOrEqual(8);
        if (section==='orders' && width<=540) await expect(first.locator('time')).toHaveCSS('font-size','12px');
      }
      if (section==='receipt' && width<1280) {
        expect(await first.innerText()).not.toMatch(/Barry|MK10/);
        await expect(first.locator('time')).toHaveCSS('font-size', '12px');
        await expect(first.getByText(language==='zh'?'已登记收款':'Receipt recorded', {exact:true}).last()).toBeVisible();
      }
      if (section==='receipt' && width<=540) {
        const controls = page.getByTestId('receipt-manager-primary-actions').getByRole('button');
        expect(await controls.allInnerTexts()).toEqual(language==='zh'?['创建','生成','上传']:['Create','Generate','Upload']);
        const boxes = await controls.evaluateAll(buttons => buttons.map(b=>b.getBoundingClientRect().top));
        expect(new Set(boxes).size).toBe(1);
        await expect(controls.locator('svg:visible')).toHaveCount(3);
      }
      if (section==='invoice' && width>=1280) {
        const meta = records.nth(1);
        await expect(meta.getByText('（Jet）')).toBeVisible();
        const dateRow = await meta.locator('[data-slot=card-description] span:visible').evaluateAll(nodes =>
          nodes.map(node => ({ text: node.textContent, y: node.getBoundingClientRect().top })));
        const dates = dateRow.filter(r => r.text?.includes('2026') || r.text?.includes('BOXU1234567'));
        expect(dates).toHaveLength(4);
        expect(dates[2].text).toMatch(/ETA|预计到港/);
        expect(dates[3].text).toContain('BOXU1234567');
        expect(new Set(dates.map(r => r.y)).size).toBe(1);
        await expect(first.locator('[data-more]')).toBeHidden();
        await expect(first.getByRole('button',{name:/删除整张账单 INV-10|Delete entire invoice INV-10/})).toBeVisible();
      }
      if (section!=='invoice') expect.soft(await first.evaluate(el=>getComputedStyle(el).display)).toBe(width>=1280?'table-row':'grid');
    }
    expect(requests).toBe(count);
    if (section === 'invoice') {
      const second = records.nth(1);
      await expect(second.getByText('（Jet）')).toBeVisible();
      await expect(second.getByText(/BOXU1234567/)).toBeHidden();
      await second.locator('[data-more]').click();
      const sheet = page.getByRole('dialog');
      await expect(sheet.getByText('Jet', { exact: true })).toBeVisible();
      await expect(sheet.getByText('BOXU1234567', { exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
    }
    const primary = await first.innerText();
    for (const field of section==='invoice' ? ['INV-10','7,500','2026'] : section==='orders' ? ['PPM-10','MK10','5,000','2026'] : ['0010010','PPM-10','7,500','2026']) {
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
    const details = section==='invoice' ? first : page.getByRole('dialog');
    await expect(details.getByText(section==='invoice'?'PPM-10':section==='orders'?'Note 10':language==='zh'?'修改收据':'Edit receipt',{exact:true})).toBeVisible();
    if (section!=='invoice') await expect(details.getByRole('button',{name:/删除|Delete|Request deletion/i}).first()).toBeVisible();
    if (section==='orders') {
      await expect(details.getByText('Barry 10')).toBeVisible();
      await expect(details.getByText('System 10')).toBeVisible();
      await page.screenshot({path:info.outputPath('order-sheet.png'),animations:'disabled'});
      await page.keyboard.press('Escape');
      await expect(button).toBeFocused();
      await button.click();
      await details.getByRole('button',{name:/删除订单 PPM-10|Delete order PPM-10/}).click();
      const confirmation = page.getByRole('alertdialog');
      await expect(confirmation).toBeVisible();
      await confirmation.getByRole('button',{name:/^(Cancel|取消)$/}).click();
      await expect(confirmation).toBeHidden();
      await expect(details).toBeHidden();
    }
    if (section==='invoice') {
      await expect(first.getByRole('button',{name:/删除|Delete|Edit|编辑/i})).toHaveCount(0);
      await page.screenshot({path:info.outputPath('invoice-expanded.png')});
    }
    if (section==='receipt') {
      await page.keyboard.press('Escape');
      const returned = records.nth(9);
      await expect(returned.getByText(language==='zh'?'已退预付款池':'Returned to pool',{exact:true})).toBeVisible();
      await returned.locator('[data-more]').click();
      await expect(details.getByText(/转移驳回，已转入预付款池|Relocation rejected/)).toContainText('3,000');
      await expect(details.getByText(/后续转出|Transferred since/)).toContainText(/500.*APPLIED-01/);
      await page.keyboard.press('Escape');
      await button.click();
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
    await expect(button).toHaveAttribute('aria-expanded',section==='invoice'?'true':'false');
    expect(requests).toBe(callsAfterSearch);
    if (section==='orders') await expect(first.getByRole('checkbox')).toBeChecked();
    if (section==='invoice') {
      const sheet = page.getByRole('dialog');
      const rowActions = first.getByRole('button',{name:/更多操作 PPM-10|More actions PPM-10/});
      const invoiceActions = first.getByRole('button',{name:/更多操作 INV-10|More actions INV-10/});
      for (const trigger of [rowActions,invoiceActions]) {
        await trigger.click();
        if (trigger===rowActions) {
          await expect(sheet.getByRole('button',{name:/^(编辑|Edit)$/})).toBeVisible();
          await expect(sheet.getByRole('button',{name:/订单转移|Order Relocation/})).toBeVisible();
          await page.screenshot({path:info.outputPath('invoice-line-sheet.png'),animations:'disabled'});
        }
        const control = sheet.getByRole('button',{name:trigger===rowActions
          ? /删除订单 PPM-10|Delete order PPM-10/ : /删除整张账单 INV-10|Delete entire invoice INV-10/});
        const prompt = page.waitForEvent('dialog').then(async d => { await d.dismiss(); return d.message(); });
        await control.click();
        const message = await prompt;
        expect(message).toContain('INV-10');
        expect(message).toContain('USD 3500.25');
        expect(message).toContain('USD 1499.75');
        await expect(button).toHaveAttribute('aria-expanded','true');
      }
      expect(requests).toBe(callsAfterSearch);
      await rowActions.click();
      await sheet.getByRole('button',{name:/订单转移|Order Relocation/}).click();
      const relocation = page.getByRole('dialog', {name:/订单转移|Order Relocation/});
      await expect(relocation.getByText('INV-10 / PPM-10 · MK10')).toBeVisible();
      await expect(relocation.getByRole('button',{name:/一键转移未付|Transfer Outstanding Only/})).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(relocation).toBeHidden();
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
      await invoiceActions.click();
      await sheet.getByRole('button',{name:/编辑日期|Edit Dates/}).click();
      await expect(first.locator('input[type=date]:visible')).toHaveCount(2);
      const filters = page.getByRole('button',{name:/^筛选|^Filters/});
      await filters.click();
      const missing = page.getByRole('button',{name:/未填发货日期|Missing Ship Date/});
      await missing.click();
      await expect(records).toHaveCount(0);
      await filters.click();
      await expect(filters).toContainText('1');
      await filters.click();
      await page.getByRole('button',{name:/重置筛选|Reset Filters/}).click();
      await expect(search).toHaveValue('');
      await expect(first).toBeVisible();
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

test('zero share can only close, with an explicit one-time return of the receipt', async ({page,baseURL},info)=>{
  await page.context().addCookies([{url:baseURL!,name:'NEXT_LOCALE',value:'zh'}]);
  await page.setViewportSize({width:390,height:844});
  const decisions: unknown[]=[];
  const preview={kind:'UNPAID',orderNo:'TEST-01',invoiceNo:'TEST',originalMark:'ALFA',targetMark:'BETA',
    previousPaid:'600.00',previousDue:'400.00',amount:'400.00',paid:'0.00',before:'400.00',after:'0.00',receipts:[]};
  await page.route('**/api/**',route=>{
    const request=route.request(), endpoint=new URL(request.url()).pathname.slice(5);
    let data:unknown=[];
    if(endpoint==='auth') data={id:'fixture',role:'ADMIN',level:2,name:'Admin',email:'fixture@example.com'};
    if(endpoint==='order-relocation' && request.method()==='POST'){
      decisions.push(request.postDataJSON());
      data={status:'REJECTED'};
    }else if(endpoint==='order-relocation' && decisions.length===0){
      data=[{requestId:'zero',preview,createdAt:date,requester:'Demo',canReview:true,canReject:true,changed:true,
        financial:true,reviewRevision:'after-price',originalMark:'ALFA',targetMark:'BETA',amount:'0.00',applied:'0.00',
        originalDue:'0.00',targetDue:'0.00',orderAmount:'600.00',currentPaid:'600.00',currentDue:'0.00',
        originalId:'A',targetId:'B',entries:[],hold:'ZERO',returned:'300.00',returnCount:1}];
    }
    return route.fulfill({json:{success:true,data}});
  });
  await page.goto('/deletions');
  const main=page.locator('main');
  await expect(main.getByText(/当前份额已为零/)).toBeVisible();
  await expect(main.getByRole('button',{name:'确认最新账务并批准'})).toBeDisabled();
  const reject=main.getByRole('button',{name:'拒绝',exact:true});
  await expect(reject).toBeEnabled();
  await expect(main.getByText(/拒绝后转入预付款池/)).toContainText('BETA · $300.00');
  await reject.scrollIntoViewIfNeeded();
  await page.screenshot({path:info.outputPath('rejection.png')});
  for(const confirm of [false,true]){
    const result=page.waitForEvent('dialog');
    const click=reject.click();
    const prompt=await result;
    const text=prompt.message();
    if(confirm) await prompt.accept(); else await prompt.dismiss();
    await click;
    expect(text).toContain('BETA · 1 笔收款 · $300.00');
    if(!confirm) expect(decisions).toHaveLength(0);
  }
  await expect(main.getByRole('button',{name:/订单转移审批/})).toHaveText('订单转移审批0');
  expect(decisions).toEqual([{action:'reject',requestId:'zero',reviewRevision:'after-price',assignments:{}}]);
});

test('approval card includes relocations and opens the five inbox sections', async ({ page, baseURL }, info) => {
  await page.context().addCookies([{url:baseURL!, name:'NEXT_LOCALE', value:'zh'}]);
  await page.setViewportSize({width:390, height:844});
  const preview = { kind:'PART', orderNo:'DEMO-07', invoiceNo:'INV-10', originalMark:'ALFA', targetMark:'BETA',
    amount:'500.00',previousDue:'800.00',previousPaid:'200.00', paid:'200.00', due:'800.00', before:'800.00', after:'300.00',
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
      expect(req.postDataJSON()).toEqual({action:'approve',requestId:'request-1',reviewRevision:'fresh',assignments:{r1:'B'}});
      pending = false;
      data = {status:'APPLIED'};
    } else if (endpoint==='order-relocation' && pending) {
      data = [{requestId:'request-1', preview, createdAt:date, requester:'Demo', note:'客户确认', canReview:true, changed:true,financial:true,reviewRevision:'fresh',originalMark:'ALFA',targetMark:'BETA',amount:'500.00',applied:'0.00',originalDue:'250.00',targetDue:'500.00',orderAmount:'1000.00',currentPaid:'250.00',currentDue:'750.00',originalId:'A',targetId:'B',entries:[{id:'r1',from:'A',defaultId:'A',amount:'50.00',no:'R-07',editable:true}]}];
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
  await main.getByLabel('付款归属 R-07').selectOption('B');
  await expect(main.getByText(/BETA · 本次已付 .50.00 · 剩余欠款 .450.00/)).toBeVisible();
  for (const width of [390,320,1440,390]) {
    await page.setViewportSize({width,height:844});
    await expect(main.getByRole('button',{name:'确认最新账务并批准'})).toBeVisible();
    expect(await main.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    await page.screenshot({path:info.outputPath('approval-'+width+'.png')});
  }
  await main.getByRole('button',{name:'确认最新账务并批准'}).click();
  await expect(header).toHaveAttribute('aria-expanded','false');
  await expect(header).toHaveText('订单转移审批0');
  await page.goBack();
  await expect(page.getByRole('link',{ name:/待审批 0 其中订单转移 0 笔/ })).toBeVisible();
});
