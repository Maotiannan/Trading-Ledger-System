import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import { PDFDocument, PDFArray, PDFRawStream, decodePDFRawStream } from 'pdf-lib';

const { PrismaClient } = createRequire(import.meta.url)('@prisma/client');
export const name = 'payment-history-report';

async function pdfText(bytes) {
  const document = await PDFDocument.load(bytes);
  return document.getPages().flatMap(page => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray
      ? contents.asArray().map(ref => document.context.lookup(ref))
      : [contents];
    return streams.flatMap(stream => {
      if (!(stream instanceof PDFRawStream)) return [];
      const content = Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');
      return [...content.matchAll(/<([\dA-F]+)> Tj/g)].map(([, hex]) => Buffer.from(hex, 'hex').toString('latin1'));
    });
  }).join('\n');
}

export default async function run(t) {
  const url = new URL(process.env.DATABASE_URL || '');
  if (url.hostname !== '127.0.0.1' || url.port !== '3307' || url.pathname !== '/trading_ledger_test') {
    throw new Error('Isolated database required');
  }
  const db = new PrismaClient();
  try {
    await t.initAdmin();
    await t.loginAdmin();
    const mark = t.unique('history').toUpperCase();
    const makeEmail = label => `${mark}-${label}@example.com`.toLowerCase();
    const password = 'HistorySales@2026!';
    const aEmail = makeEmail('a');
    const bEmail = makeEmail('b');
    const a = (await t.createUser({ email: aEmail, password, role: 'SALES', name: 'Source branch' })).data.data;
    const b = (await t.createUser({ email: bEmail, password, role: 'SALES', name: 'Target branch' })).data.data;
    const customer = await db.customer.create({ data: {
      mark, normalizedMark: mark.replace(/[^a-z0-9]/gi, '').toLowerCase(), orderName: mark, name: mark,
      phone: '620121254', city: 'Conakry', ownerId: b.id, createdBy: b.id,
    } });
    const invoice = await db.invoice.create({ data: { invNo: `INV-${mark}`, createdBy: b.id } });
    const hiddenInvoice = await db.invoice.create({ data: { invNo: `PRIVATE-${mark}`, createdBy: a.id } });
    const order = (suffix, isPrivate = false) => db.order.create({ data: {
      invoiceId: isPrivate ? hiddenInvoice.id : invoice.id, createdBy: isPrivate ? a.id : b.id,
      customerId: isPrivate ? null : customer.id, orderNo: `${mark}-${suffix}`, amount: 1000, orderBalance: 900,
    } });
    const [hiddenOrder, sourceOrder, targetOrder] = await Promise.all([order('A', true), order('01'), order('02')]);
    const stamp = new Date();
    const saveReceipt = (ref, target, usd, status = 'SR_Received', offset = 0) => db.receipt.create({ data: {
      receiptNo: ref, orderId: target.id, orderNo: target.orderNo, customerId: target.customerId,
      usd, status, createdBy: target.createdBy, createdAt: new Date(+stamp + offset),
    } });
    const [hidden, partial, full, incoming, moved, pending, voided, first, partialTarget] = await Promise.all([
      saveReceipt('RESTRICTED-ORIGINAL-' + mark, hiddenOrder, 60, 'TRANSFERRED'),
      saveReceipt('PARTIAL-' + mark, sourceOrder, 100.25),
      saveReceipt('FULL-' + mark, sourceOrder, 40, 'TRANSFERRED'),
      saveReceipt('IN-' + mark, targetOrder, 60),
      saveReceipt('LOCAL-' + mark, targetOrder, 40),
      saveReceipt('PENDING-' + mark, targetOrder, 10, 'SIGNING_PENDING', -1000),
      saveReceipt('VOID-' + mark, targetOrder, 30, 'SR_Received', -2000),
      saveReceipt('REAL-' + mark, targetOrder, 100, 'SR_Received', -3000),
      saveReceipt('MOVE-PART-' + mark, targetOrder, 35.02),
    ]);
    const edge = (source, dest, state, amount = dest.usd) => db.balanceTransfer.create({ data: {
      fromOrderId: source.orderId, toOrderId: dest.orderId, sourceReceiptId: source.id, generatedReceiptId: dest.id,
      amount, state, createdBy: b.id,
    } });
    await edge(hidden, incoming, 'COMPLETED');
    await edge(full, moved, 'COMPLETED');
    await edge(partial, pending, 'PENDING_SIGNATURE');
    await edge(partial, voided, 'VOIDED');
    await edge(partial, partialTarget, 'COMPLETED');
    const legacy = await saveReceipt('TRANSFER-' + mark, targetOrder, 12);
    const fundingReceipt = await saveReceipt('FUNDING-' + mark, sourceOrder, 50);
    const funding = await db.receiptFunding.create({ data: {
      receiptId: fundingReceipt.id, originalReceiptId: fundingReceipt.id, originalOrderId: sourceOrder.id,
      originalCustomerId: customer.id, receivedAmount: fundingReceipt.usd, receiptSnapshot: {},
    } });
    const credit = await db.prepaymentCredit.create({ data: { fundingId: funding.id, customerId: customer.id, amount: 50 } });
    await db.prepaymentAllocation.createMany({ data: [
      { fundingId: funding.id, creditId: credit.id, orderId: sourceOrder.id, state: 'APPLIED', amount: 16.75 },
      { fundingId: funding.id, creditId: credit.id, orderId: targetOrder.id, state: 'APPLIED', amount: 20 },
      { fundingId: funding.id, creditId: credit.id, orderId: sourceOrder.id, state: 'RESERVED', amount: 5 },
    ] });
    const imageName = mark + '.png';
    const imageUrl = '/upload/images/' + imageName;
    await writeFile(path.join(process.env.UPLOAD_DIR, imageName), 'Printed reference: ' + hidden.receiptNo);
    await db.receipt.update({ where: { id: incoming.id }, data: { imageUrl, imageName } });

    await t.logout();
    await t.login(bEmail, password);
    const get = path => t.request('GET', path, { expectedStatus: 200 }).then(result => result.data.data);
    const binary = async path => {
      const response = await fetch(new URL(path, t.baseUrl), { headers: { cookie: t.cookieHeader() } });
      t.assertEqual(response.status, 200, path);
      return Buffer.from(await response.arrayBuffer());
    };
    const query = (name, value) => `${name}=${encodeURIComponent(value)}`;
    const customerPaths = [
      '/api/dashboard/customer-history-search?action=history&' + query('customerId', customer.id),
      '/api/customer?action=order-history&' + query('customerId', customer.id) + '&' + query('orderName', mark),
    ];
    const expectations = [
      [partial, 'PARTIALLY_TRANSFERRED', 100.25, 65.23, 'DIRECT', null],
      [full, 'TRANSFERRED', 40, 0, 'DIRECT', null],
      [incoming, 'SR_Received', 60, 60, 'BALANCE_TRANSFER', null],
      [moved, 'SR_Received', 40, 40, 'BALANCE_TRANSFER', full.receiptNo],
      [pending, 'SIGNING_PENDING', 10, 0, 'BALANCE_TRANSFER', partial.receiptNo],
      [voided, 'VOIDED', 30, 0, 'BALANCE_TRANSFER', partial.receiptNo],
      [partialTarget, 'SR_Received', 35.02, 35.02, 'BALANCE_TRANSFER', partial.receiptNo],
      [legacy, 'SR_Received', 12, 12, 'BALANCE_TRANSFER', null],
    ];
    function verify(name, rows, list) {
      const present = new Map(rows.map(row => [row.receiptNo, row]));
      for (const [receipt, status, original, applied, source, sourceNo] of list) {
        const row = present.get(receipt.receiptNo);
        t.assertOk(Boolean(row), name + ': history keeps ' + status);
        t.assertEqual(JSON.stringify([row.displayStatus, row.originalReceiptAmount, row.appliedToOrderAmount, row.paymentSource, row.transferSourceReceiptNo]),
          JSON.stringify([status, original, applied, source, sourceNo]), name + ': amounts, status and source agree for ' + status);
      }
      t.assertOk(!JSON.stringify(rows).includes(hidden.receiptNo), name + ': hidden source number is not in response');
      if (present.has(incoming.receiptNo)) t.assertEqual(present.get(incoming.receiptNo).imageUrl, null, name + ': signed image carrying the hidden source is not offered');
    }
    for (const path of customerPaths) verify(path, (await get(path)).receipts, [
      ...expectations, [fundingReceipt, 'SR_Received', 50, 16.75, 'PREPAYMENT_FUNDING', null],
    ]);
    verify('source order', await get('/api/invoice?' + query('orderId', sourceOrder.id)), expectations.slice(0, 2));
    verify('target order', await get('/api/invoice?' + query('orderId', targetOrder.id)), [
      ...expectations.slice(2), [fundingReceipt, 'SR_Received', 50, 20, 'ALLOCATION', null],
    ]);

    const everyday = await get('/api/receipt?status=SR_Received&status=SIGNING_PENDING');
    t.assertOk(!everyday.some(row => row.id === voided.id), 'voided is absent when normal receipt statuses are selected');
    t.assertEqual(everyday.find(row => row.id === incoming.id)?.imageUrl, null, 'main list also withholds the protected image');
    const assetPath = '/api/upload-image?' + query('path', imageUrl);
    await t.request('GET', assetPath, { expectedStatus: 403 });
    await t.request('HEAD', assetPath, { headers: { 'If-None-Match': '*' }, expectedStatus: 403 });
    const archive = await get('/api/receipt?status=VOIDED');
    t.assertEqual(JSON.stringify(archive.map(row => [row.id, row.signedTransferState])), JSON.stringify([[voided.id, 'VOIDED']]),
      'voided is retained and independently searchable');

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await binary('/api/report?format=excel'));
    const summary = workbook.getWorksheet('Summary');
    const totals = Object.fromEntries(summary.getRows(2, summary.rowCount - 1).map(row => [row.getCell(1).value, row.getCell(2).value]));
    t.assertEqual(totals['Actual incoming funds (USD, excludes internal transfers)'], 290.25, 'Excel counts only real incoming funds once');
    t.assertEqual(totals.Voided, 1, 'Excel includes voided in the historic counts');
    const sheet = workbook.getWorksheet('Receipts');
    const rows = Object.fromEntries(sheet.getRows(2, sheet.rowCount - 1).map(row => [row.getCell(1).value, row.values.slice(3, 8)]));
    t.assertEqual(JSON.stringify(rows[voided.receiptNo]), JSON.stringify([30, 0, 'Voided', 'Internal balance transfer', partial.receiptNo]), 'Excel stores separate numeric amounts and voided label');
    t.assertEqual(JSON.stringify(rows[incoming.receiptNo]), JSON.stringify([60, 60, 'Receipt recorded', 'Internal balance transfer', '']), 'Excel has a transfer with an empty restricted reference');
    t.assertEqual(JSON.stringify(rows[legacy.receiptNo]), JSON.stringify([12, 12, 'Receipt recorded', 'Internal balance transfer', '']), 'Excel does not report unlinked legacy transfers as new receipts');
    t.assertEqual(JSON.stringify(rows[fundingReceipt.receiptNo]), JSON.stringify([50, 16.75, 'Receipt recorded', 'Prepayment receipt', '']), 'Excel does not count the other order or reserved allocations on the original funding row');
    t.assertOk(!JSON.stringify(rows).includes(hidden.receiptNo), 'Excel does not expose another branch source');
    const pdf = await pdfText(await binary('/api/report?format=pdf'));
    for (const expected of ['Voided: 1', 'Pending signature: 1', 'Fully transferred: 1', 'Partially transferred: 1',
      'Actual incoming funds (USD, excludes internal transfers): $290.25', 'Original USD', 'Applied USD', 'Internal balance transfer',
      '$100.25', '$65.23', '$0.00']) t.assertOk(pdf.includes(expected), 'PDF contains ' + expected);
    t.assertOk(!pdf.includes(hidden.receiptNo), 'PDF does not expose a restricted reference');

    const detail = await db.detail.create({ data: {
      createdBy: b.id, totalAmount: first.usd, date: stamp,
      items: { create: { mark, orderNo: targetOrder.orderNo, amount: first.usd, receiptId: first.id } },
    } });
    const predatesFirst = new Date(+first.createdAt - 1000);
    await db.receipt.update({ where: { id: voided.id }, data: { createdAt: predatesFirst } });
    const exportPath = '/api/detail?action=export-pic&' + query('detailId', detail.id);
    const withVoided = await binary(exportPath);
    await db.receipt.update({ where: { id: voided.id }, data: { createdAt: stamp } });
    const withoutEarlyVoided = await binary(exportPath);
    t.assertOk(withVoided.equals(withoutEarlyVoided), 'an earlier voided receipt does not change the exported first-payment image');
    await saveReceipt('EARLIER-VALID-' + mark, targetOrder, 25, 'SR_Received', -6000);
    t.assertOk(!(await binary(exportPath)).equals(withVoided), 'an earlier valid receipt still changes the first-payment image');
    await t.logout();
    await t.loginAdmin();
    const allowedImage = await t.request('GET', assetPath, { expectedStatus: 200 });
    t.assertOk(allowedImage.text.includes(hidden.receiptNo), 'manager authorized for the source still receives the original bytes');
    t.assertEqual(allowedImage.headers.get('cache-control'), 'private, no-store', 'signed transfer image is not retained in browser cache');
    await t.logout();
  } finally {
    await db.$disconnect();
  }
}
