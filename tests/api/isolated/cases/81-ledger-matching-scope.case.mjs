export const name = 'ledger-matching-scope';

export default async function run(t) {
  await t.initAdmin();
  await t.loginAdmin();
  const mark = t.unique('scope').toUpperCase();
  const password = 'BranchScope@2026!';
  const aEmail = `${mark}-a@example.com`.toLowerCase();
  const bEmail = `${mark}-b@example.com`.toLowerCase();
  for (const email of [aEmail, bEmail]) {
    await t.createUser({ email, password, role: 'ADMIN', name: email });
  }
  const post = (path, json, expectedStatus = 200) => t.request('POST', path, { json, expectedStatus }).then(res => res.data?.data);
  const get = (path) => t.request('GET', path, { expectedStatus: 200 }).then(res => res.data?.data);
  const login = async (email) => { await t.logout(); await t.login(email, password); };
  const customer = (c) => post('/api/customer', {
    action: 'create', mark, orderName: mark, name: `${mark} Branch ${c}`,
    phone: c === 'A' ? '620123811' : '620123812', city: 'Conakry',
  });
  const orderNo = `${mark}-01`;
  const invoice = (label, orders) => post('/api/invoice', { invNo: `${mark}-${label}`, orders });
  const createReceipt = (label, no, customerId) => post('/api/receipt', {
    action: 'direct-create', receiptNo: `${mark}-R-${label}`, usd: 215,
    orderNo: no, customerMark: mark, customerId,
  });
  const preview = (no) => get(`/api/detail?action=order-preview&orderNo=${encodeURIComponent(no)}&amount=215`);

  await login(aEmail);
  const a = await customer('A');
  const aInvoice = await invoice('A', [{ orderNo, amount: 1700, customerMark: mark, customerId: a.id }]);
  const aReceipt = await createReceipt('A', orderNo, a.id);
  t.assertEqual(aReceipt.orderId, aInvoice.orders[0].id, 'Branch A attaches to its own invoice');

  await login(bEmail);
  const b = await customer('B');
  t.assertEqual((await preview(orderNo)).matchedReceiptId, null, 'preview only returns authorized candidates');
  await post('/api/invoice', { invNo: `${mark}-A`, orders: [{ orderNo, amount: 30, customerMark: mark }] }, 409);
  const bInvoice = await invoice('B', [{ orderNo, amount: 2700, customerMark: mark, customerId: b.id }]);
  const bOrderId = bInvoice.orders[0].id;
  t.assertOk(bOrderId !== aReceipt.orderId, 'equal invoice order text does not merge across branches');
  const bReceipt = await createReceipt('B', orderNo, b.id);
  t.assertEqual(bReceipt.orderId, bOrderId, 'Receipt posts to the same branch order');
  t.assertEqual(bReceipt.customerId, b.id, 'Identical MARK resolves within the same branch');
  t.assertEqual((await preview(orderNo)).matchedReceiptId, bReceipt.id, 'an older equal-amount receipt does not displace the permitted receipt');

  const detail = await post('/api/detail', {
    action: 'direct-create', items: [{ mark, orderNo, amount: 215 }],
  });
  t.assertEqual(detail.items[0].receiptId, bReceipt.id, 'automatic linking agrees with preview');
  const similarOrderNo = `${mark}-02`;
  const separate = await post('/api/detail', {
    action: 'direct-create', items: [{ mark, orderNo: similarOrderNo, amount: 215 }],
  });
  t.assertOk(separate.items[0].receipt.orderId !== bOrderId, 'a near match creates a distinct pool order');
  const similarRows = await get(`/api/receipt?search=${encodeURIComponent(similarOrderNo)}`);
  t.assertEqual(similarRows.find(row => row.id === separate.items[0].receiptId)?.order?.invoice?.invNo,
    'Un_Associated', 'the new near-match order is assigned to the unmatched pool');

  const alias = `${mark}ALIAS-01`;
  const grouped = await invoice('ALIAS', [{ orderNo: `${mark}ALIAS-01/${mark}ALIAS-02`,
    amount: 900, customerMark: mark, customerId: b.id }]);
  const childEmail = `${mark}-sales@example.com`.toLowerCase();
  await t.createUser({ email: childEmail, password, role: 'SALES', name: childEmail });
  await login(childEmail);
  const childReceipt = await createReceipt('CHILD', alias, null);
  // The parent account can act on the child's receipt; the child cannot claim
  // the parent's invoice unless it is granted by the existing owner hierarchy.
  t.assertOk(childReceipt.orderId !== grouped.orders[0].id, 'child does not inherit parent write access');
  await login(bEmail);
  t.assertEqual((await preview(alias)).matchedReceiptId, null, 'bound receipts are not matched to another order by text alone');
  const aliasConfirm = await createReceipt('ALIAS', alias, b.id);
  t.assertEqual(aliasConfirm.orderId, grouped.orders[0].id, 'registered composite alias still resolves in-scope');
  const childUnique = `${mark}CHILD-01`;
  await login(childEmail);
  const childOwn = await createReceipt('CHILD-OWN', childUnique, null);
  await login(bEmail);
  t.assertEqual((await preview(childUnique)).matchedReceiptId, childOwn.id, 'manager can match descendant receipt');

  await login(aEmail);
  const aRows = await get(`/api/invoice?search=${encodeURIComponent(`${mark}-A`)}`);
  const aOrder = aRows.find(row => row.id === aInvoice.id)?.orders?.find(row => row.id === aReceipt.orderId);
  t.assertEqual(Number(aOrder?.amount), 1700, 'the other branch invoice amount is unchanged');
  t.assertEqual((await preview(orderNo)).matchedReceiptId, aReceipt.id, 'the other branch original receipt is unchanged');
  await t.logout();
}
