import ExcelJS from 'exceljs';
import { PDFDocument } from 'pdf-lib';

export async function companyFileFixtures() {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Synthetic company attachment');
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Synthetic').addRow(['Company', 'Fixture only']);
  return [
    { name: 'company.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) },
    { name: 'company.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WnKXuQAAAAASUVORK5CYII=', 'base64') },
    { name: 'company.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic company attachment\n') },
    { name: 'company.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(await workbook.xlsx.writeBuffer()) },
  ];
}
