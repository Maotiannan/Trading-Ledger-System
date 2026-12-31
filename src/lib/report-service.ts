import { customerAccessWhere } from '@/lib/customer-scope';
import {activeMoves,attributedOrders,type Move} from './relocation/portions';
import ExcelJS from 'exceljs';
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import { db } from '@/lib/db';
import { recordAuditEvent } from '@/lib/audit';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { formatOrderNameDisplay } from '@/lib/display-format';
import type { CurrentUser } from '@/lib/request-auth';
import { addMoney, moneyToNumber } from '@/lib/money';
import { formatReceiptHistoryAmount, receiptHistorySourceLabel, receiptHistoryStatusLabel } from '@/lib/receipt-history-labels';
import { projectReceiptHistoryPayment, receiptHistoryPaymentSelect } from '@/lib/receipt-history-payment';
import { computeOrderBalanceFromReceipts } from '@/lib/order-balance';
import { activeSettlements,rounding,type Adjustments } from '@/lib/settlement/balance';
import { receiptBalanceSelect, paymentAllocationsSelect } from '@/lib/prepayments/balance-select';
import {
  buildDetailVisibilityWhere,
  buildInvoiceVisibilityWhere,
  buildOrderVisibilityWhere,
  buildReceiptVisibilityWhere,
  buildSwiftVisibilityWhere,
  getOwnerVisibleIds,
} from '@/lib/resource-visibility';

export type ReportExportFormat = 'excel' | 'pdf';

export function buildReportFileName(ext: 'xlsx' | 'pdf'): string {
  const date = new Date().toISOString().slice(0, 10);
  return `trading-ledger-report-${date}.${ext}`;
}

const english = (_zh: string, en: string) => en;
const reportReceiptSelect = { receiptNo: true, orderNo: true, date: true, createdAt: true, ...receiptHistoryPaymentSelect } as const;

type ReportPayment = ReturnType<typeof projectReceiptHistoryPayment>;

// Follow order visibility for billed shares, and the current credit holder for deposits.
// Never include the original payer's identity in a transferred credit summary.
async function roundingSummary(ownerIds: string[]): Promise<Array<[string, number]>> {
  const holders = await db.customer.findMany({where:{ownerId:{in:ownerIds}},select:{id:true}});
  const rows = await db.settlementAdjustment.findMany({
    where: { reversedAt:null, OR:[
      {order: buildOrderVisibilityWhere(ownerIds)},
      {kind:'CREDIT',creditId:{not:null},customerId:{in:holders.map(c=>c.id)}},
    ]},
    select: {amount:true},
  });
  return [
    ['Rounding: shortfalls (USD, non-cash)', moneyToNumber(addMoney(rows.filter(r=>r.amount.gt(0)).map(r=>r.amount)))],
    ['Rounding: overpayments (USD, non-cash)', moneyToNumber(addMoney(rows.filter(r=>r.amount.lt(0)).map(r=>r.amount)).abs())],
  ];
}
function receiptSummary(receipts: ReportPayment[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  let effective = 0;
  let internal = 0;
  for (const row of receipts) {
    counts.set(row.displayStatus, (counts.get(row.displayStatus) ?? 0) + 1);
    if (row.appliedToOrderAmount > 0) effective++;
    if (row.paymentSource === 'BALANCE_TRANSFER') internal++;
  }
  return [
    ['Receipt records (all statuses)', receipts.length],
    ['Receipts with effective order credit', effective],
    ['Pending signature', counts.get('SIGNING_PENDING') ?? 0],
    ['Voided', counts.get('VOIDED') ?? 0],
    ['Partially transferred', counts.get('PARTIALLY_TRANSFERRED') ?? 0],
    ['Fully transferred', counts.get('TRANSFERRED') ?? 0],
    ['Internal transfer records (included above)', internal],
    ['Actual incoming funds (USD, excludes internal transfers)', moneyToNumber(addMoney(receipts.map(row => row.cashInflowAmount)))],
  ];
}

async function exportExcel(currentUser: CurrentUser) {
  const ownerIds = await getOwnerVisibleIds(currentUser);
  const invoiceWhere = buildInvoiceVisibilityWhere(ownerIds);
  const orderWhere = buildOrderVisibilityWhere(ownerIds);
  const receiptWhere = buildReceiptVisibilityWhere(ownerIds);
  const detailWhere = buildDetailVisibilityWhere(ownerIds);
  const swiftWhere = buildSwiftVisibilityWhere(ownerIds);

  const [invoices, receipts, details, swifts, adjustments] = await Promise.all([
    db.invoice.findMany({
      where: invoiceWhere,
      include: {
        orders: {
          where: orderWhere,
          include: {
            customer:{select:{mark:true}},relocations:activeMoves,
            receipts: {
              where: receiptWhere,
              select: receiptBalanceSelect,
            },
            settlements: activeSettlements, paymentAllocations: paymentAllocationsSelect,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    db.receipt.findMany({ where: receiptWhere, select: reportReceiptSelect, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
    db.detail.findMany({ where: detailWhere, orderBy: { createdAt: 'desc' } }),
    db.swift.findMany({ where: swiftWhere, orderBy: { createdAt: 'desc' } }),
    roundingSummary(ownerIds),
  ]);

  const payments = receipts.map(row => projectReceiptHistoryPayment(row, ownerIds));
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Trading-Ledger-System';
  workbook.created = new Date();

  const summary = workbook.addWorksheet('Summary');
  summary.addRow(['Metric', 'Value']);
  summary.addRow(['Invoices', invoices.length]);
  for (const row of receiptSummary(payments)) summary.addRow(row);
  for (const row of adjustments) summary.addRow(row);
  summary.addRow(['Details', details.length]);
  summary.addRow(['Swifts', swifts.length]);
  summary.addRow(['Receipt credit columns apply only to the linked order. Invoice Received also includes qualifying allocations.']);
  summary.getColumn(1).width = 61;
  summary.getColumn(2).width = 18;
  summary.getRow(1).font = { bold: true };

  const invoiceSheet = workbook.addWorksheet('Invoices');
  invoiceSheet.addRow(['Invoice No', 'Order Count', 'Amount', 'Received', 'Balance', 'Raw balance', 'Rounding adjustment']);
  invoiceSheet.getRow(1).font = { bold: true };
  for (const invoice of invoices) {
    const amount = invoice.orders.reduce((sum, order) => sum + Number(order.amount), 0);
    const received = invoice.orders.reduce((sum, order) => sum + Number(order.amount) - computeOrderBalanceFromReceipts(order), 0);
    const raw = addMoney(invoice.orders.map(o=>computeOrderBalanceFromReceipts(o)));
    const adjustment = addMoney(invoice.orders.map(o=>rounding(o)));
    invoiceSheet.addRow([invoice.invNo, invoice.orders.length, amount, moneyToNumber(received), moneyToNumber(raw.minus(adjustment)), moneyToNumber(raw),moneyToNumber(adjustment)]);
  }

  const relocated=await relocationRows(currentUser,invoices.flatMap(inv=>inv.orders.map(o=>({...o,invoice:inv}))));
  if(relocated.length){
    const sheet=workbook.addWorksheet('Order Relocation');
    sheet.addRow(['Invoice','Order','Current MARK','Amount USD','Paid USD','Due USD','Pending due USD','Approval']);
    for(const line of relocated)sheet.addRow(line);
    sheet.columns.forEach(c=>{c.width=24});
  }

  const receiptSheet = workbook.addWorksheet('Receipts');
  receiptSheet.addRow([
    'Receipt No', 'Order No', 'Original Amount (USD)', 'Applied Amount (USD)', 'Status', 'Payment Source', 'Source Receipt No', 'Date',
  ]);
  receiptSheet.getRow(1).font = { bold: true };
  [25, 30, 24, 24, 24, 28, 25, 14].forEach((width, index) => { receiptSheet.getColumn(index + 1).width = width; });
  receiptSheet.getColumn(3).numFmt = '#,##0.00';
  receiptSheet.getColumn(4).numFmt = '#,##0.00';
  receipts.forEach((receipt, index) => {
    const row = payments[index];
    receiptSheet.addRow([
      receipt.receiptNo || '',
      formatOrderNameDisplay(receipt.orderNo, ''),
      row.originalReceiptAmount,
      row.appliedToOrderAmount,
      receiptHistoryStatusLabel(row.displayStatus, english),
      receiptHistorySourceLabel(row.paymentSource, english),
      row.transferSourceReceiptNo || '',
      receipt.date ? receipt.date.toISOString().slice(0, 10) : '',
    ]);
  });

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return {
    fileBuffer: buffer,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    counts: {
      invoiceCount: invoices.length,
      receiptCount: receipts.length,
      detailCount: details.length,
      swiftCount: swifts.length,
    },
  };
}

function fitPdfText(value: string, font: PDFFont, charset: Set<number>, size: number, width: number) {
  const text = Array.from(value, char => (char.codePointAt(0) || 0) >= 32 && charset.has(char.codePointAt(0) || 0) ? char : '?');
  if (font.widthOfTextAtSize(text.join(''), size) <= width) return text.join('');
  let end = text.length;
  while (end > 0 && font.widthOfTextAtSize(text.slice(0, end).join('') + '...', size) > width) end--;
  return text.slice(0, end).join('') + '...';
}

async function relocationRows(user:CurrentUser,orders:Array<Parameters<typeof computeOrderBalanceFromReceipts>[0]&Adjustments&{
 invoice:{invNo:string};customerId?:string|null;customerMark?:string|null;customer?:{mark:string|null}|null;orderNo:string;relocations?:Move[]}>){
 const owners = orders.some(o => o.relocations?.length) ? (await customerAccessWhere(user)).ownerId.in : [];
 return orders.flatMap(o=>!o.relocations?.length?[]:attributedOrders(o,computeOrderBalanceFromReceipts(o))
  .filter(p => p.customerId === o.customerId || o.relocations?.some(m => m.customerId === p.customerId && owners.includes(m.customer.ownerId)))
  .map(p=>[
  o.invoice.invNo,o.orderNo,p.customer?.mark||o.customerMark||'-',Number(p.amount),moneyToNumber(addMoney([p.amount,-p.outstanding,rounding(o,p.customerId??undefined).negated()])),p.outstanding,p.pendingDue,p.pending?'Pending':'Confirmed'
 ]));
}
async function exportPdf(currentUser: CurrentUser) {
  const ownerIds = await getOwnerVisibleIds(currentUser);
  const [invoiceCount, receipts, detailCount, swiftCount, adjustments] = await Promise.all([
    db.invoice.count({ where: buildInvoiceVisibilityWhere(ownerIds) }),
    db.receipt.findMany({
      where: buildReceiptVisibilityWhere(ownerIds), select: reportReceiptSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    }),
    db.detail.count({ where: buildDetailVisibilityWhere(ownerIds) }),
    db.swift.count({ where: buildSwiftVisibilityWhere(ownerIds) }),
    roundingSummary(ownerIds),
  ]);
  const payments = receipts.map(row => projectReceiptHistoryPayment(row, ownerIds));
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([842, 595]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const charset = new Set(font.getCharacterSet());

  let y = 560;
  page.drawText('Trading Ledger Report', { x: 40, y, size: 22, font: bold, color: rgb(0.1, 0.1, 0.1) });
  y -= 26;
  page.drawText("Generated: " + new Date().toISOString(), { x: 40, y, size: 10, font, color: rgb(0.35, 0.35, 0.35) });
  y -= 24;

  page.drawText('Summary', { x: 40, y, size: 14, font: bold });
  y -= 16;
  const summary = [
    ['Invoices', invoiceCount],
    ['Details', detailCount],
    ['Swifts', swiftCount],
    ...receiptSummary(payments),
    ...adjustments,
  ] as const;
  for (const [label, value] of summary) {
    const shown = label.includes('(USD,') ? formatReceiptHistoryAmount(value) : String(value);
    page.drawText(label + ": " + shown, { x: 40, y, size: 10, font });
    y -= 13;
  }
  page.drawText('Applied amount is for the linked order only. See Excel for the complete receipt history.', { x: 40, y, size: 9, font });
  y -= 28;

  page.drawText('Recent Receipts (Top 10, all statuses)', { x: 40, y, size: 13, font: bold });
  y -= 18;
  const columns = [
    { title: 'Date', x: 40, width: 62 },
    { title: 'Receipt / Order No', x: 105, width: 196 },
    { title: 'Original USD', x: 304, width: 84 },
    { title: 'Applied USD', x: 391, width: 84 },
    { title: 'Status', x: 478, width: 103 },
    { title: 'Payment Source / Source Receipt No', x: 584, width: 218 },
  ];
  for (const column of columns) page.drawText(column.title, { x: column.x, y, size: 9, font: bold });
  y -= 16;
  for (const [index, receipt] of receipts.slice(0, 10).entries()) {
    const row = payments[index];
    const values = [
      (receipt.date || receipt.createdAt).toISOString().slice(0, 10),
      [receipt.receiptNo, formatOrderNameDisplay(receipt.orderNo, '')].filter(Boolean).join(' / ') || '-',
      formatReceiptHistoryAmount(row.originalReceiptAmount),
      formatReceiptHistoryAmount(row.appliedToOrderAmount),
      receiptHistoryStatusLabel(row.displayStatus, english),
      [receiptHistorySourceLabel(row.paymentSource, english), row.transferSourceReceiptNo].filter(Boolean).join(' / '),
    ];
    for (const [index, column] of columns.entries()) {
      page.drawText(fitPdfText(values[index], font, charset, 8.5, column.width), { x: column.x, y, size: 8.5, font });
    }
    y -= 15;
  }

  const moves=await db.orderRelocation?.count({where:{revokedAt:null,order:buildOrderVisibilityWhere(ownerIds)}});
  if(moves){
    const orders=await db.order.findMany({where:{...buildOrderVisibilityWhere(ownerIds),relocations:{some:{revokedAt:null}}},
      include:{invoice:{select:{invNo:true}},customer:{select:{mark:true}},relocations:activeMoves,receipts:{where:buildReceiptVisibilityWhere(ownerIds),select:receiptBalanceSelect},settlements:activeSettlements,paymentAllocations:paymentAllocationsSelect}});
    let current=page;
    for(const [i,line] of (await relocationRows(currentUser,orders)).entries()){
      if(i%28===0){
        current=pdfDoc.addPage([842,595]);y=555;
        current.drawText('Order Relocation  /  Invoice, Order, Current MARK, Amount, Paid, Due, Pending due (USD), Approval',{x:40,y,font:bold,size:14});y-=28;
      }
      line.forEach((v,j)=>current.drawText(fitPdfText(typeof v==='number'?v.toFixed(2):v,font,charset,10,j<3?105:95),{x:[30,140,250,360,460,560,660,760][j],y,font,size:10}));
      y-=17;
    }
  }
  return {
    fileBuffer: Buffer.from(await pdfDoc.save()),
    contentType: 'application/pdf',
    counts: { invoiceCount, receiptCount: receipts.length, detailCount, swiftCount },
  };
}

export async function exportReport(currentUser: CurrentUser, format: ReportExportFormat) {
  const result = format === 'excel' ? await exportExcel(currentUser) : await exportPdf(currentUser);
  const summaryMessage = `报表导出已生成：当前可见范围内账单 ${result.counts.invoiceCount}，收据 ${result.counts.receiptCount}，明细 ${result.counts.detailCount}，SWIFT ${result.counts.swiftCount}`;

  await recordAuditEvent({
    action: auditActions.REPORT_EXPORT,
    actorId: currentUser.id,
    targetType: auditTargetTypes.REPORT,
    metadata: {
      format,
      ...result.counts,
    },
  });

  return {
    ...result,
    fileName: buildReportFileName(format === 'excel' ? 'xlsx' : 'pdf'),
    message: summaryMessage,
  };
}
