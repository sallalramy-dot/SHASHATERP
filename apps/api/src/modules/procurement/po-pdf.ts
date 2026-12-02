import PDFDocument from 'pdfkit';
import { formatMoney } from '../sales/quotation-pdf';
import { drawLogo } from '../../common/brand';

export interface PoPdfData {
  watermark: string | null;
  company: { legal_name: string; vat_trn: string | null; address: Record<string, unknown> };
  po: {
    number: string;
    revision: number;
    order_date: string;
    expected_delivery: string | null;
    currency: string;
    vat_rate: string;
    incoterms: string | null;
    payment_terms: string | null;
    delivery_address: string | null;
    supplier_reference: string | null;
    project_reference: string | null;
    notes: string | null;
    subtotal: string;
    vat_amount: string;
    total: string;
    buyer_name: string | null;
    buyer_email: string | null;
  };
  supplier: {
    code: string;
    name: string;
    vat_trn: string | null;
    address: Record<string, unknown>;
    contact_name: string | null;
    contact_email: string | null;
  };
  lines: {
    line_no: number;
    sku: string | null;
    supplier_sku: string | null;
    description: string;
    quantity: string;
    uom: string;
    unit_price: string;
    line_total: string;
    expected_delivery: string | null;
  }[];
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

export const poRef = (po: { number: string; revision: number }) =>
  po.revision > 0 ? `${po.number} Rev ${po.revision}` : po.number;

/** Purchase order sent to the supplier. Never shows internal notes or AED conversion. */
export function renderPoPdf(d: PoPdfData): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: 40, bottom: 50, left: 40, right: 40 },
    bufferPages: true,
    info: { Title: `Purchase order ${poRef(d.po)}`, Author: d.company.legal_name },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const left = 40;
  const width = doc.page.width - 80;

  const below = drawLogo(doc, left, 34);
  doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(11).text(d.company.legal_name, left, below);
  doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(addr(d.company.address));
  if (d.company.vat_trn) doc.text(`TRN: ${d.company.vat_trn}`);
  const headerEnd = doc.y;
  doc
    .font('Helvetica-Bold')
    .fontSize(18)
    .fillColor(NAVY)
    .text('PURCHASE ORDER', left, 40, { width, align: 'right' });
  doc
    .font('Helvetica')
    .fontSize(9)
    .fillColor('#000')
    .text(`No. ${poRef(d.po)}`, { width, align: 'right' })
    .text(`Date ${day(d.po.order_date)}`, { width, align: 'right' });

  doc.moveDown(2);
  const top = Math.max(doc.y, headerEnd + 14, 110);
  const col = width / 2 - 10;
  doc.font('Helvetica-Bold').fontSize(9).fillColor(NAVY).text('SUPPLIER', left, top);
  doc
    .font('Helvetica')
    .fillColor('#000')
    .text(`${d.supplier.name} (${d.supplier.code})`, { width: col });
  if (addr(d.supplier.address)) doc.text(addr(d.supplier.address), { width: col });
  if (d.supplier.vat_trn) doc.text(`TRN: ${d.supplier.vat_trn}`, { width: col });
  if (d.supplier.contact_name)
    doc.text(
      `Attn: ${d.supplier.contact_name}${d.supplier.contact_email ? ` · ${d.supplier.contact_email}` : ''}`,
      { width: col },
    );
  const leftEnd = doc.y;
  const terms: [string, string | null][] = [
    ['Delivery date', d.po.expected_delivery && day(d.po.expected_delivery)],
    ['Deliver to', d.po.delivery_address],
    ['Incoterms', d.po.incoterms],
    ['Payment', d.po.payment_terms],
    ['Your reference', d.po.supplier_reference],
    ['Project', d.po.project_reference],
    ['Buyer', [d.po.buyer_name, d.po.buyer_email].filter(Boolean).join(' · ') || null],
  ];
  doc.y = top;
  for (const [k, v] of terms) {
    if (!v) continue;
    const y = doc.y;
    doc
      .font('Helvetica-Bold')
      .fillColor(NAVY)
      .text(k, left + col + 20, y, { width: 80 });
    doc
      .font('Helvetica')
      .fillColor('#000')
      .text(v, left + col + 100, y, { width: col - 80 });
  }
  doc.y = Math.max(doc.y, leftEnd) + 16;

  // Lines
  const cols = [
    { h: 'No.', w: 30, a: 'left' },
    { h: 'Item', w: 95, a: 'left' },
    { h: 'Description', w: width - 30 - 95 - 60 - 80 - 85, a: 'left' },
    { h: 'Qty', w: 60, a: 'right' },
    { h: `Unit price (${d.po.currency})`, w: 80, a: 'right' },
    { h: `Total (${d.po.currency})`, w: 85, a: 'right' },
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
    if (doc.y > doc.page.height - 120) doc.addPage();
    const item = [l.supplier_sku, l.sku && l.sku !== l.supplier_sku ? `(${l.sku})` : null]
      .filter(Boolean)
      .join(' ');
    const desc = l.expected_delivery
      ? `${l.description}\nDelivery: ${day(l.expected_delivery)}`
      : l.description;
    row([
      String(l.line_no),
      item || '–',
      desc,
      `${qty(l.quantity)} ${l.uom}`,
      price(l.unit_price),
      formatMoney(l.line_total),
    ]);
  }
  doc.moveDown(0.5);
  const totals: [string, string, boolean][] = [
    ['Subtotal', formatMoney(d.po.subtotal), false],
    [`VAT ${Number(d.po.vat_rate)}%`, formatMoney(d.po.vat_amount), false],
    [`Total (${d.po.currency})`, formatMoney(d.po.total), true],
  ];
  for (const [k, v, b] of totals) {
    const y = doc.y;
    doc.font(b ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
    doc.text(k, left + width - 250, y, { width: 150, align: 'right' });
    doc.text(v, left + width - 95, y, { width: 95, align: 'right' });
  }
  if (d.po.notes) {
    doc.moveDown(1.5);
    doc.font('Helvetica-Bold').fillColor(NAVY).text('Notes', left);
    doc.font('Helvetica').fillColor('#000').text(d.po.notes, { width });
  }
  doc.moveDown(1.5);
  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor(GREY)
    .text(
      'Please quote our PO number on your delivery note and invoice. Goods are received subject to inspection; ' +
        'quantities above the ordered quantity are not accepted.',
      left,
      doc.y,
      { width },
    );

  const range = doc.bufferedPageRange();
  for (let p = range.start; p < range.start + range.count; p++) {
    doc.switchToPage(p);
    // The footer sits inside the bottom margin; without this PDFKit adds a blank page.
    doc.page.margins.bottom = 0;
    doc
      .fontSize(7.5)
      .fillColor(GREY)
      .text(
        `${poRef(d.po)} · Page ${p - range.start + 1} of ${range.count}`,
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
