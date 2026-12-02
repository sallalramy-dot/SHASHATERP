import PDFDocument from 'pdfkit';
import { formatMoney } from '../sales/quotation-pdf';
import { drawLogo } from '../../common/brand';

export interface InvoicePdfData {
  watermark: string | null;
  company: { legal_name: string; vat_trn: string | null; address: Record<string, unknown> };
  invoice: {
    kind: 'invoice' | 'credit_note';
    number: string | null;
    invoice_date: string;
    due_date: string | null;
    currency: string;
    fx_rate: string;
    customer_reference: string | null;
    payment_terms: string | null;
    project_code: string | null;
    sales_order_number: string | null;
    original_invoice_number: string | null;
    reason: string | null;
    notes: string | null;
    subtotal: string;
    vat_amount: string;
    total: string;
    total_base: string;
  };
  customer: {
    code: string;
    name: string;
    vat_trn: string | null;
    billing_address: Record<string, unknown>;
  };
  lines: {
    line_no: number;
    description: string;
    quantity: string;
    uom: string;
    unit_price: string;
    line_total: string;
    vat_rate: string;
    vat_amount: string;
  }[];
  footer: string | null;
  bankDetails: string | null;
}

const NAVY = '#13294b';
const GREY = '#667085';
const LINE = '#d0d5dd';
const qty = (v: string) =>
  Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 4 });
const price = (v: string) =>
  Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const day = (v: string) =>
  new Date(`${v}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
const addr = (a: Record<string, unknown>) =>
  ['line1', 'line2', 'city', 'emirate', 'country']
    .map((k) => (typeof a[k] === 'string' ? (a[k] as string) : ''))
    .filter(Boolean)
    .join(', ');

/**
 * UAE tax invoice / tax credit note: the words "Tax Invoice", the
 * supplier's and (if registered) the customer's TRN, sequential number,
 * date, VAT per line and the VAT total in AED. Never shows costs.
 */
export function renderInvoicePdf(d: InvoicePdfData): Promise<Buffer> {
  const credit = d.invoice.kind === 'credit_note';
  const title = credit ? 'TAX CREDIT NOTE' : 'TAX INVOICE';
  const ref = d.invoice.number ?? 'DRAFT';
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: 40, bottom: 50, left: 40, right: 40 },
    bufferPages: true,
    info: { Title: `${title} ${ref}`, Author: d.company.legal_name },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const left = 40;
  const width = doc.page.width - 80;
  const cur = d.invoice.currency;

  const below = drawLogo(doc, left, 34);
  doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(11).text(d.company.legal_name, left, below);
  doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(addr(d.company.address));
  if (d.company.vat_trn) doc.text(`TRN: ${d.company.vat_trn}`);
  const headerEnd = doc.y;
  doc
    .font('Helvetica-Bold')
    .fontSize(18)
    .fillColor(NAVY)
    .text(title, left, 40, { width, align: 'right' });
  doc
    .font('Helvetica')
    .fontSize(9)
    .fillColor('#000')
    .text(`No. ${ref}`, { width, align: 'right' })
    .text(`Date ${day(d.invoice.invoice_date)}`, { width, align: 'right' });

  doc.moveDown(2);
  const top = Math.max(doc.y, headerEnd + 14, 110);
  const col = width / 2 - 10;
  doc.font('Helvetica-Bold').fontSize(9).fillColor(NAVY).text('BILL TO', left, top);
  doc
    .font('Helvetica')
    .fillColor('#000')
    .text(`${d.customer.name} (${d.customer.code})`, { width: col });
  if (addr(d.customer.billing_address)) doc.text(addr(d.customer.billing_address), { width: col });
  if (d.customer.vat_trn) doc.text(`Customer TRN: ${d.customer.vat_trn}`, { width: col });
  const leftEnd = doc.y;
  const terms: [string, string | null][] = [
    ['Due date', d.invoice.due_date && day(d.invoice.due_date)],
    ['Payment terms', d.invoice.payment_terms],
    ['Your reference', d.invoice.customer_reference],
    ['Project', d.invoice.project_code],
    ['Sales order', d.invoice.sales_order_number],
    ['Against invoice', d.invoice.original_invoice_number],
    ['Reason', d.invoice.reason],
  ];
  doc.y = top;
  for (const [k, v] of terms) {
    if (!v) continue;
    const y = doc.y;
    doc
      .font('Helvetica-Bold')
      .fillColor(NAVY)
      .text(k, left + col + 20, y, { width: 85 });
    doc
      .font('Helvetica')
      .fillColor('#000')
      .text(v, left + col + 105, y, { width: col - 85 });
  }
  doc.y = Math.max(doc.y, leftEnd) + 16;

  const cols = [
    { h: 'No.', w: 28, a: 'left' },
    { h: 'Description', w: width - 28 - 55 - 70 - 75 - 40 - 65, a: 'left' },
    { h: 'Qty', w: 55, a: 'right' },
    { h: `Unit price`, w: 70, a: 'right' },
    { h: `Net (${cur})`, w: 75, a: 'right' },
    { h: 'VAT %', w: 40, a: 'right' },
    { h: `VAT (${cur})`, w: 65, a: 'right' },
  ] as const;
  const row = (cells: string[], bold = false) => {
    const y = doc.y;
    let x = left;
    let h = 0;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5);
    cells.forEach((c, i) => {
      doc.text(c, x + 2, y, { width: cols[i].w - 4, align: cols[i].a });
      h = Math.max(h, doc.y - y);
      x += cols[i].w;
    });
    doc.y = y + h + 4;
    doc
      .moveTo(left, doc.y - 2)
      .lineTo(left + width, doc.y - 2)
      .strokeColor(LINE)
      .stroke();
  };
  doc.fillColor(NAVY);
  row(
    cols.map((c) => c.h),
    true,
  );
  doc.fillColor('#000');
  for (const l of d.lines) {
    if (doc.y > doc.page.height - 140) doc.addPage();
    row([
      String(l.line_no),
      l.description,
      `${qty(l.quantity)} ${l.uom}`,
      price(l.unit_price),
      formatMoney(l.line_total),
      `${Number(l.vat_rate)}%`,
      formatMoney(l.vat_amount),
    ]);
  }
  doc.moveDown(0.5);
  const totals: [string, string, boolean][] = [
    [`Total excluding VAT (${cur})`, formatMoney(d.invoice.subtotal), false],
    [`VAT (${cur})`, formatMoney(d.invoice.vat_amount), false],
    [`Total including VAT (${cur})`, formatMoney(d.invoice.total), true],
  ];
  if (cur !== 'AED') {
    const vatAed = (Number(d.invoice.vat_amount) * Number(d.invoice.fx_rate)).toFixed(2);
    totals.push([`VAT in AED (rate ${Number(d.invoice.fx_rate)})`, formatMoney(vatAed), false]);
    totals.push(['Total in AED', formatMoney(d.invoice.total_base), false]);
  }
  for (const [k, v, b] of totals) {
    const y = doc.y;
    doc.font(b ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
    doc.text(k, left + width - 300, y, { width: 200, align: 'right' });
    doc.text(v, left + width - 95, y, { width: 95, align: 'right' });
  }
  if (d.invoice.notes) {
    doc.moveDown(1.5);
    doc.font('Helvetica-Bold').fillColor(NAVY).text('Notes', left);
    doc.font('Helvetica').fillColor('#000').text(d.invoice.notes, { width });
  }
  if (d.bankDetails && !credit) {
    doc.moveDown(1.2);
    doc.font('Helvetica-Bold').fillColor(NAVY).text('Bank details', left);
    doc.font('Helvetica').fillColor('#000').text(d.bankDetails, { width });
  }
  if (d.footer) {
    doc.moveDown(1.5);
    doc.font('Helvetica').fontSize(8).fillColor(GREY).text(d.footer, left, doc.y, { width });
  }

  const range = doc.bufferedPageRange();
  for (let p = range.start; p < range.start + range.count; p++) {
    doc.switchToPage(p);
    // The footer sits inside the bottom margin; without this PDFKit adds a blank page.
    doc.page.margins.bottom = 0;
    doc
      .fontSize(7.5)
      .fillColor(GREY)
      .text(
        `${title} ${ref} · Page ${p - range.start + 1} of ${range.count}`,
        40,
        doc.page.height - 30,
        {
          width,
          align: 'center',
          lineBreak: false,
        },
      );
    if (d.watermark) {
      doc.save();
      doc.rotate(-35, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc
        .fontSize(64)
        .fillColor('#b42318')
        .opacity(0.12)
        .text(d.watermark, 0, doc.page.height / 2 - 40, {
          width: doc.page.width,
          align: 'center',
          lineBreak: false,
        });
      doc.restore();
      doc.opacity(1);
    }
  }
  doc.end();
  return done;
}
