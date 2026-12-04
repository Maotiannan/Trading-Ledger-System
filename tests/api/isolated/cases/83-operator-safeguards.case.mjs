export const name = 'operator-safeguards';

export default async function run(t) {
  await t.initAdmin();
  await t.loginAdmin();
  const previousLocale = t.cookies.get('NEXT_LOCALE');
  const mark = t.unique('operator').toUpperCase();
  const get = (path) => t.request('GET', path, { expectedStatus: 200 }).then(row => row.data.data);
  const post = (path, json) => t.request('POST', path, { json, expectedStatus: 200 }).then(row => row.data.data);
  const context = (orderNo) => get('/api/invoice?' + new URLSearchParams({ action: 'order-context', orderNo, receiptEntry: '1' }));
  const saleEmail = mark.toLowerCase() + '@example.com';
  const salePassword = 'OperatorFixture@2026!';
  await t.createUser({ email: saleEmail, password: salePassword, name: mark, role: 'SALES' });

  const receipt = { action: 'direct-create', receiptNo: 'R-' + mark, orderNo: mark + '-01', customerMark: mark, usd: 30, isDeposit: false };
  t.assertEqual((await context(receipt.orderNo)).receiptDestination, 'unassociated', 'unknown order previews the unmatched pool');
  const original = await post('/api/receipt', receipt);
  t.assertEqual((await context(receipt.orderNo)).receiptDestination, 'unassociated', 'existing unmatched order keeps its pool');
  const depositOrder = mark + '-02';
  await post('/api/receipt', { ...receipt, receiptNo: null, orderNo: depositOrder, isDeposit: true });
  t.assertEqual((await context(depositOrder)).receiptDestination, 'deposit-pool', 'existing deposit order keeps the deposit pool');
  const formalOrder = mark + '-03';
  await post('/api/invoice', { invNo: 'INV-' + mark, orders: [{ orderNo: formalOrder, amount: 100, customerMark: mark }] });
  t.assertEqual((await context(formalOrder)).receiptDestination, 'formal', 'visible formal invoice does not trigger the unmatched warning');
  const numberConflict = (locale, action) => {
    t.cookies.set('NEXT_LOCALE', locale);
    const payload = { ...receipt, action, receiptNo: ' ' + receipt.receiptNo + ' ' };
    return t.request('POST', '/api/receipt', {
      ...(action === 'confirm' ? { form: { action, data: JSON.stringify(payload) } } : { json: payload }),
      headers: { 'accept-language': locale }, expectedStatus: 409,
    }).then(row => row.data);
  };
  const expectedConflict = await numberConflict('en', 'direct-create');
  t.assertEqual(expectedConflict.error, 'This receipt number already exists. Choose another number.', 'operator sees a number-specific conflict');
  t.assertEqual(JSON.stringify(expectedConflict.detail), JSON.stringify({ receiptNo: receipt.receiptNo }), 'conflict only includes the number supplied');
  t.assertEqual(JSON.stringify(await numberConflict('en', 'confirm')), JSON.stringify(expectedConflict), 'upload and direct entry agree');

  const detail = await post('/api/detail', { action: 'direct-create', items: [{ mark, orderNo: mark + '-04', amount: 200 }] });
  const { swift } = await post('/api/swift', { action: 'direct-create', detailId: detail.id, amount: 100, senderName: mark, date: '2026-12-01' });
  for (const [resource, id] of [['detail', detail.id], ['swift', swift.id]]) {
    t.assertOk((await get('/api/' + resource)).some(row => row.id === id), resource + ' continues to list without status parameters');
    t.assertEqual((await get('/api/' + resource + '?statusSelection=none')).length, 0, resource + ' explicitly empty selection returns zero');
  }
  t.assertOk((await get('/api/detail?action=waiting-options&statusSelection=none')).some(row => row.id === detail.id), 'list filter does not affect waiting-options');

  const signedErrors = { zh: '请选择原订单、目标订单并输入正确金额', en: 'Select the source and target orders and enter a valid amount.' };
  const prepaymentErrors = { zh: '转移金额必须大于零。', en: 'Transfer amount must be positive.' };
  for (const locale of ['zh', 'en']) {
    t.cookies.set('NEXT_LOCALE', locale);
    const headers = { 'accept-language': locale === 'en' ? 'zh' : 'en' };
    const signed = await t.request('PUT', '/api/invoice', { json: { action: 'transferBalance' }, expectedStatus: 400, headers });
    t.assertEqual(signed.data.error, signedErrors[locale], 'signed transfer validation uses ' + locale);
    const allocated = await t.request('POST', '/api/prepayment-transfers', { json: {
      requestId: mark, creditId: mark, expectedRevision: '0'.repeat(64), targetCustomerId: mark,
      targetBinding: { type: 'LEDGER_ORDER', id: mark }, amount: '0.00', reason: 'Isolated validation',
    }, expectedStatus: 409, headers });
    t.assertEqual(allocated.data.code, 'PREPAYMENT_CONFLICT', 'prepayment code is unchanged');
    t.assertEqual(allocated.data.error, prepaymentErrors[locale], 'prepayment validation uses ' + locale);
  }

  await t.logout();
  await t.login(saleEmail, salePassword);
  const hidden = await context(formalOrder);
  t.assertEqual(hidden.receiptDestination, 'unassociated', 'a foreign formal order is not a visible match');
  t.assertEqual(hidden.exactMatches.length, 0, 'preview does not disclose a foreign invoice');
  t.assertOk(!(await get('/api/receipt')).some(row => row.id === original.id), 'other account cannot read the original');
  t.assertEqual(JSON.stringify(await numberConflict('en', 'direct-create')), JSON.stringify(expectedConflict), 'cross-account duplicate returns exactly the same response');
  if (previousLocale) t.cookies.set('NEXT_LOCALE', previousLocale);
  else t.cookies.delete('NEXT_LOCALE');
  await t.logout();
}
