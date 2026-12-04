import { writeFileSync } from 'node:fs';

export const name = 'signed-balance-transfer';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WnKXuQAAAAASUVORK5CYII=', 'base64');

const body = response => response.data.data;

export default async function run(t) {
  await t.initAdmin();
  await t.loginAdmin();
  const mark = `TS${Date.now()}`;
  const sourceNo = `${mark}-01`;
  const targetNo = `${mark}-02`;
  const poolTargetNo = `${mark}-03`;
  const get = (path, expectedStatus = 200) => t.request('GET', path, { expectedStatus }).then(body);
  const post = (path, json, expectedStatus = 200) => t.request('POST', path, { json, expectedStatus }).then(body);
  const payer = `Signed transfer customer ${mark}`;
  const customer = await post('/api/customer', { action: 'create', mark, orderName: mark, name: payer, phone: '624000000', city: 'Conakry' });
  const invoiceNo = `TRANSFER-INVOICE-${mark}`;
  await post('/api/invoice', { invNo: invoiceNo, orders: [{ orderNo: targetNo, amount: 1500, customerId: customer.id, customerMark: mark }] });
  await post('/api/receipt', { action: 'direct-create', receiptNo: `ORIGINAL-${mark}`, usd: 1000, orderNo: sourceNo,
    customerId: customer.id, customerMark: mark, payer, isDeposit: true });
  async function readReceipt(receiptNo) {
    const rows = await get(`/api/receipt?search=${encodeURIComponent(receiptNo)}`);
    return rows.find(row => row.receiptNo === receiptNo);
  }
  async function order(orderNo) {
    const result = await get(`/api/invoice?search=${encodeURIComponent(orderNo)}`);
    return result.flatMap(row => row.orders).find(row => row.orderNo === orderNo);
  }
  const original = await readReceipt(`ORIGINAL-${mark}`);
  const payload = { action: 'transferBalance', fromOrderId: original.orderId, sourceReceiptId: original.id, toOrderNo: targetNo };
  const begin = (amount, requestId, toOrderNo = targetNo, expectedStatus = 200) =>
    t.request('PUT', '/api/invoice', { json: { ...payload, toOrderNo, transferAmount: amount, requestId }, expectedStatus }).then(body);
  const sources = () => get(`/api/invoice?action=transfer-balance-sources&orderId=${original.orderId}`);
  const temp = t.writeTempFile(`signed-transfer-${mark}.png`, '');
  writeFileSync(temp, image);
  async function prepareFinalize(opened) {
    const ticket = await get(`/api/receipt-generator?action=resume-by-receipt&receiptId=${opened.receiptId}`);
    t.assertOk(ticket.layout.motif.includes(original.receiptNo), 'signed ticket identifies original receipt');
    t.assertEqual(ticket.layout.paymentMode, 'Transfert interne', 'no fictitious cash payment');
    t.assertEqual(ticket.layout.fraisStatus, 'Sans objet', 'no fictitious fee payment');
    t.assertOk(!ticket.layout.clientName.includes('Transferred from'), 'client name is independent of transfer source');
    const file = { filePath: temp, filename: 'isolated.png', contentType: 'image/png' };
    return (expectedStatus = 200) => t.request('POST', '/api/receipt-generator', { form: {
      action: 'finalize', receiptId: opened.receiptId, sessionId: opened.sessionId,
      receiverDigest: ticket.ticketDigest, payerDigest: ticket.ticketDigest, receiptImage: file, receiverSignature: file, payerSignature: file,
    }, expectedStatus }).then(body);
  }
  const idempotency = crypto.randomUUID();
  const [opened, replay] = await Promise.all([begin(300, idempotency), begin(300, idempotency)]);
  t.assertEqual(opened.receiptId, replay.receiptId, 'concurrent retry opens exactly one receipt');
  t.assertEqual(opened.sessionId, replay.sessionId, 'same signing session on retry');
  t.assertOk(/^\d{7}$/.test(opened.receiptNo), 'seven-digit official number allocated');
  await begin(301, idempotency, targetNo, 409);
  t.assertEqual((await sources()).available, '700.00', 'opening reserves 300');
  t.assertEqual(Number((await order(targetNo)).orderBalance), 1500, 'target balance has not posted');
  await post('/api/detail', { action: 'direct-create', items: [{ orderNo: sourceNo, receiptId: original.id, amount: 1000 }] }, 400);

  const req = await post('/api/deletion', { action: 'request', targetType: 'RECEIPT', targetId: opened.receiptId, reason: 'synthetic' });
  const submit = await prepareFinalize(opened);
  await submit(409);
  t.assertEqual((await sources()).available, '700.00', 'pending deletion has not released the source');
  await post('/api/deletion', { action: 'reject', requestId: req.id });
  const posted = await submit();
  const duplicate = await submit();
  t.assertEqual(duplicate.imageUrl, posted.imageUrl, 'finalize retry returns the already attached image');
  t.assertEqual(Number((await order(targetNo)).orderBalance), 1200, 'target posts exactly once');

  const other = await begin(700, crypto.randomUUID(), poolTargetNo);
  const second = await prepareFinalize(other);
  await second();
  const transferred = await readReceipt(original.receiptNo);
  t.assertEqual(transferred.status, 'TRANSFERRED', 'source state becomes transferred only after its last cent posts');
  t.assertEqual(transferred.transferSummary.transferred, '1000.00', 'source still shows original paid amount and both allocations');
  t.assertEqual(Number(transferred.usd), 1000, 'original printed amount stays unchanged');
  const child = await readReceipt(other.receiptNo);
  t.assertEqual(child.needsCustomerFix, false, 'unique target customer resolved into deposit pool');
  t.assertEqual((await get('/api/receipt?statusSelection=none')).length, 0, 'explicit empty status selection returns no rows');
  await post('/api/receipt', { action: 'reverse-transfer', receiptId: other.receiptId });
  const voided = await readReceipt(other.receiptNo);
  t.assertEqual(voided.signedTransferState, 'VOIDED', 'reversed document remains visible and void');
  t.assertOk(Boolean(voided.imageUrl), 'reversed document retains signed image');
  t.assertEqual((await readReceipt(original.receiptNo)).transferSummary.remaining, '700.00', 'reversal restores source remainder only');

  await post('/api/detail', { action: 'direct-create', items: [{ orderNo: sourceNo, mark, receiptId: original.id, amount: 700 }] });
  const details = await get('/api/detail');
  const originalDetail = details.find(row => row.items.some(item => item.receiptId === original.id));
  const throughSwift = await begin(700, crypto.randomUUID());
  const linkedFinalize = await prepareFinalize(throughSwift);
  await post('/api/swift', { action: 'direct-create', detailId: originalDetail.id, amount: 700,
    date: '2026-10-21', senderName: 'Isolated bank' });
  const swifts = await get('/api/swift');
  const swift = swifts.find(row => row.detailId === originalDetail.id);
  t.assertOk(Boolean(swift?.id), 'isolated SWIFT exists');
  t.assertEqual((await linkedFinalize()).receiptStatus, 'Bank_Transfer', 'finalization reads actual status after SWIFT moves');
  await post('/api/swift', { action: 'mark-received', swiftId: swift.id });
  t.assertEqual((await readReceipt(throughSwift.receiptNo)).status, 'RECEIVED', 'SWIFT advances the inherited receipt');
  t.assertEqual((await readReceipt(original.receiptNo)).status, 'TRANSFERRED', 'SWIFT never overwrites the source state');
  const after = (await get('/api/detail')).find(row => row.id === originalDetail.id);
  t.assertEqual(JSON.stringify(after.items.map(row => [row.id, row.receiptId, row.orderNo, row.amount])),
    JSON.stringify(originalDetail.items.map(row => [row.id, row.receiptId, row.orderNo, row.amount])),
    'historical detail item identities, amounts and original order are unchanged');
  await post('/api/detail', { action: 'direct-create', items: [{ orderNo: targetNo, receiptId: throughSwift.receiptId, amount: 700 }] }, 400);
}
