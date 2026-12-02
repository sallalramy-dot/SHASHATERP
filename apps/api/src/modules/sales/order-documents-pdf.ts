import PDFDocument from 'pdfkit';
import { drawLogo } from '../../common/brand';
import { formatMoney } from './quotation-pdf';

/**
 * Customer documents of a sales order that are not tax documents:
 *
 * - Order Acknowledgement (OA): confirms the customer's PO against the
 *   accepted quotation option, with the same sections, prices and terms the
 *   customer was quoted. Lines hidden on the quotation stay hidden.
 * - Delivery Note (DN): what left the warehouse in one goods issue, with
 *   serials and lots, and boxes for the customer to sign. It shows no prices.
 *
 * Neither ever shows a cost or margin.
 */

const NAVY = '#13294b';
const GREY = '#667085';
const LINE = '#d0d5dd';

type Address = Record<string, unknown>;

export interface CompanyBlock {
  legal_name: string;
  vat_trn: string | null;
  address: Address;
}

export interface CustomerBlock {
  code: string;
  name: string;
  vat_trn: string | null;
  billing_address: Address;
}

export interface AcknowledgementPdfData {
  company: CompanyBlock;
  customer: CustomerBlock;
  contactName: string | null;
  watermark: string | null;
  order: {
    number: string;
    order_date: string | Date;
    customer_po_number: string | null;
    customer_po_date: string | null;
    quotation_ref: string;
    option_name: string | null;
    project_name: string | null;
    project_reference: string | null;
    requested_delivery: string | null;
    currency: string;
    vat_rate: string;
    incoterms: string | null;
    payment_terms: string | null;
    delivery_terms: string | null;
    warranty_terms: string | null;
    subtotal: string;
    discount_amount: string;
    net_total: string;
    vat_amount: string;
    grand_total: string;
    notes: string | null;
  };
  sections: {
    title: string;
    description: string | null;
    price_display: 'lump_sum' | 'itemized';
    total: string;
    lines: {
      model: string | null;
      description: string;
      quantity: string;
      uom: string;
      unit_price: string;
      line_total: string;
      print_mode: 'show' | 'hidden';
    }[];
  }[];
  footer: string | null;
}

export interface DeliveryNotePdfData {
  company: CompanyBlock;
  customer: CustomerBlock | null;
  contactName: string | null;
  note: {
    number: string;
    date: string | Date;
    sales_order_number: string | null;
    customer_po_number: string | null;
    project_name: string | null;
    project_reference: string | null;
    delivery_address: string | null;
    issued_to: string | null;
    notes: string | null;
    received_by_name: string | null;
    received_on: string | null;
  };
  lines: {
    model: string | null;
    description: string;
    quantity: string;
    uom: string;
    tracking: string | null;
  }[];
}

const qty = (v: string) =>
  Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 4 });
const price = (v: string) =>
  Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
export const pdfDay = (v: string | Date) => {
  const d = v instanceof Date ? v : new Date(`${v.slice(0, 10)}T00:00:00Z`);
  return d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: v instanceof Date ? 'Asia/Dubai' : 'UTC',
  });
};
const addr = (a: Address) =>
  ['line1', 'line2', 'city', 'emirate', 'country']
    .map((k) => (typeof a[k] === 'string' ? (a[k] as string) : ''))
    .filter(Boolean)
    .join(', ');

function start(title: string, ref: string, author: string) {
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: 40, bottom: 50, left: 40, right: 40 },
    bufferPages: true,
    info: { Title: `${title} ${ref}`, Author: author },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  return { doc, done };
}

/** Logo, company block on the left; title, number and date on the right. */
function header(
  doc: PDFKit.PDFDocument,
  company: CompanyBlock,
  title: string,
  ref: string,
  date: string,
) {
  const left = 40;
  const width = doc.page.width - 80;
  const below = drawLogo(doc, left, 34);
  doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(11).text(company.legal_name, left, below);
  doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(addr(company.address));
  if (company.vat_trn) doc.text(`TRN: ${company.vat_trn}`);
  const headerEnd = doc.y;
  doc.font('Helvetica-Bold').fontSize(18).fillColor(NAVY).text(title, left, 40, {
    width,
    align: 'right',
  });
  doc
    .font('Helvetica')
    .fontSize(9)
    .fillColor('#000')
    .text(`No. ${ref}`, { width, align: 'right' })
    .text(`Date ${date}`, { width, align: 'right' });
  doc.moveDown(2);
  return Math.max(doc.y, headerEnd + 14, 110);
}

/** Party on the left, labelled facts on the right; returns the y below both. */
function parties(
  doc: PDFKit.PDFDocument,
  top: number,
  label: string,
  party: string[],
  facts: [string, string | null | undefined][],
) {
  const left = 40;
  const width = doc.page.width - 80;
  const col = width / 2 - 10;
  doc.font('Helvetica-Bold').fontSize(9).fillColor(NAVY).text(label, left, top);
  doc.font('Helvetica').fillColor('#000');
  for (const p of party) doc.text(p, { width: col });
  const leftEnd = doc.y;
  doc.y = top;
  for (const [k, v] of facts) {
    if (!v) continue;
    const y = doc.y;
    doc
      .font('Helvetica-Bold')
      .fillColor(NAVY)
      .text(k, left + col + 20, y, { width: 95 });
    doc
      .font('Helvetica')
      .fillColor('#000')
      .text(v, left + col + 115, y, { width: col - 95 });
  }
  return Math.max(doc.y, leftEnd) + 16;
}

type Col = { h: string; w: number; a: 'left' | 'right' | 'center' };

function table(doc: PDFKit.PDFDocument, cols: Col[]) {
  const left = 40;
  const width = doc.page.width - 80;
  const row = (cells: string[], opts: { bold?: boolean; fill?: string } = {}) => {
    if (doc.y > doc.page.height - 130) doc.addPage();
    const y = doc.y;
    let x = left;
    let h = 0;
    doc
      .font(opts.bold ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(8.5)
      .fillColor(opts.fill ?? '#000');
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
  return {
    head: () =>
      row(
        cols.map((c) => c.h),
        { bold: true, fill: NAVY },
      ),
    row,
  };
}

function finish(
  doc: PDFKit.PDFDocument,
  title: string,
  ref: string,
  watermark: string | null,
  done: Promise<Buffer>,
) {
  const width = doc.page.width - 80;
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
        { width, align: 'center', lineBreak: false },
      );
    if (watermark) {
      doc.save();
      doc.rotate(-35, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc
        .fontSize(64)
        .fillColor('#b42318')
        .opacity(0.12)
        .text(watermark, 0, doc.page.height / 2 - 40, {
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

function customerLines(c: CustomerBlock | null, contact: string | null) {
  if (!c) return [];
  return [
    `${c.name} (${c.code})`,
    ...(addr(c.billing_address) ? [addr(c.billing_address)] : []),
    ...(c.vat_trn ? [`Customer TRN: ${c.vat_trn}`] : []),
    ...(contact ? [`Attn: ${contact}`] : []),
  ];
}

export function renderAcknowledgementPdf(d: AcknowledgementPdfData): Promise<Buffer> {
  const title = 'ORDER ACKNOWLEDGEMENT';
  const o = d.order;
  const { doc, done } = start(title, o.number, d.company.legal_name);
  const left = 40;
  const width = doc.page.width - 80;
  const cur = o.currency;
  const top = header(doc, d.company, title, o.number, pdfDay(o.order_date));
  doc.y = parties(doc, top, 'CUSTOMER', customerLines(d.customer, d.contactName), [
    ['Your PO', o.customer_po_number],
    ['PO date', o.customer_po_date && pdfDay(o.customer_po_date)],
    ['Our quotation', o.quotation_ref + (o.option_name ? ` (${o.option_name})` : '')],
    ['Project', [o.project_name, o.project_reference].filter(Boolean).join(' · ') || null],
    ['Requested delivery', o.requested_delivery && pdfDay(o.requested_delivery)],
  ]);

  doc
    .font('Helvetica')
    .fontSize(9)
    .fillColor('#000')
    .text(
      `We thank you for your purchase order${o.customer_po_number ? ` ${o.customer_po_number}` : ''} and confirm that we have accepted it on the terms below.`,
      left,
      doc.y,
      { width },
    );
  doc.moveDown(0.8);

  const cols: Col[] = [
    { h: 'Model', w: 90, a: 'left' },
    { h: 'Description', w: width - 90 - 60 - 80 - 85, a: 'left' },
    { h: 'Qty', w: 60, a: 'right' },
    { h: 'Unit price', w: 80, a: 'right' },
    { h: `Amount (${cur})`, w: 85, a: 'right' },
  ];
  const t = table(doc, cols);
  t.head();
  for (const s of d.sections) {
    const lump = s.price_display === 'lump_sum';
    t.row([s.title, s.description ?? '', '', '', lump ? formatMoney(s.total) : ''], {
      bold: true,
      fill: NAVY,
    });
    for (const l of s.lines) {
      if (l.print_mode === 'hidden') continue;
      t.row([
        l.model ?? '',
        l.description,
        `${qty(l.quantity)} ${l.uom}`,
        lump ? '' : price(l.unit_price),
        lump ? '' : formatMoney(l.line_total),
      ]);
    }
  }
  doc.moveDown(0.5);
  const totals: [string, string, boolean][] = [];
  if (Number(o.discount_amount) > 0)
    totals.push(
      [`Subtotal (${cur})`, formatMoney(o.subtotal), false],
      [`Discount (${cur})`, `-${formatMoney(o.discount_amount)}`, false],
    );
  totals.push(
    [`Total excluding VAT (${cur})`, formatMoney(o.net_total), false],
    [`VAT ${Number(o.vat_rate)}% (${cur})`, formatMoney(o.vat_amount), false],
    [`Total including VAT (${cur})`, formatMoney(o.grand_total), true],
  );
  for (const [k, v, b] of totals) {
    const y = doc.y;
    doc.font(b ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
    doc.text(k, left + width - 300, y, { width: 200, align: 'right' });
    doc.text(v, left + width - 95, y, { width: 95, align: 'right' });
  }

  const terms: [string, string | null][] = [
    ['Incoterms', o.incoterms],
    ['Payment', o.payment_terms],
    ['Delivery', o.delivery_terms],
    ['Warranty', o.warranty_terms],
  ];
  if (terms.some(([, v]) => v)) {
    doc.moveDown(1.5);
    if (doc.y > doc.page.height - 160) doc.addPage();
    doc.font('Helvetica-Bold').fontSize(9).fillColor(NAVY).text('Terms', left);
    for (const [k, v] of terms) {
      if (!v) continue;
      const y = doc.y;
      doc.font('Helvetica-Bold').fillColor('#000').text(k, left, y, { width: 70 });
      doc.font('Helvetica').text(v, left + 75, y, { width: width - 75 });
    }
  }
  if (o.notes) {
    doc.moveDown(1);
    doc.font('Helvetica-Bold').fillColor(NAVY).text('Notes', left);
    doc.font('Helvetica').fillColor('#000').text(o.notes, { width });
  }
  doc.moveDown(1.2);
  doc
    .font('Helvetica')
    .fontSize(8.5)
    .fillColor(GREY)
    .text(
      'Please check this acknowledgement against your purchase order and tell us promptly of any difference.',
      left,
      doc.y,
      { width },
    );
  if (d.footer) {
    doc.moveDown(0.8);
    doc.fontSize(8).text(d.footer, left, doc.y, { width });
  }
  return finish(doc, title, o.number, d.watermark, done);
}

export function renderDeliveryNotePdf(d: DeliveryNotePdfData): Promise<Buffer> {
  const title = 'DELIVERY NOTE';
  const n = d.note;
  const { doc, done } = start(title, n.number, d.company.legal_name);
  const left = 40;
  const width = doc.page.width - 80;
  const top = header(doc, d.company, title, n.number, pdfDay(n.date));
  const party = d.customer
    ? customerLines(d.customer, d.contactName)
    : [n.issued_to ?? 'Site issue'];
  doc.y = parties(doc, top, 'DELIVER TO', party, [
    ['Delivery address', n.delivery_address],
    ['Sales order', n.sales_order_number],
    ['Your PO', n.customer_po_number],
    ['Project', [n.project_name, n.project_reference].filter(Boolean).join(' · ') || null],
    ['Handed to', d.customer ? n.issued_to : null],
  ]);

  const cols: Col[] = [
    { h: 'No.', w: 28, a: 'left' },
    { h: 'Model', w: 95, a: 'left' },
    { h: 'Description', w: width - 28 - 95 - 65 - 120, a: 'left' },
    { h: 'Qty', w: 65, a: 'right' },
    { h: 'Serial / lot', w: 120, a: 'left' },
  ];
  const t = table(doc, cols);
  t.head();
  d.lines.forEach((l, i) =>
    t.row([
      String(i + 1),
      l.model ?? '',
      l.description,
      `${qty(l.quantity)} ${l.uom}`,
      l.tracking ?? '',
    ]),
  );
  if (n.notes) {
    doc.moveDown(1);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(NAVY).text('Notes', left);
    doc.font('Helvetica').fillColor('#000').text(n.notes, { width });
  }

  // Signature boxes: the customer signs, stamps and dates the copy we keep.
  doc.moveDown(2);
  if (doc.y > doc.page.height - 170) doc.addPage();
  const y = doc.y;
  const box = (width - 20) / 2;
  const boxes: [string, string[]][] = [
    ['Delivered by (SHASHAT)', ['Name', 'Signature', 'Date']],
    [
      'Received in good order by (customer)',
      [
        `Name${n.received_by_name ? `: ${n.received_by_name}` : ''}`,
        'Signature and company stamp',
        `Date${n.received_on ? `: ${pdfDay(n.received_on)}` : ''}`,
      ],
    ],
  ];
  boxes.forEach(([label, rows], i) => {
    const x = left + i * (box + 20);
    doc.rect(x, y, box, 110).strokeColor(LINE).stroke();
    doc
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .fillColor(NAVY)
      .text(label, x + 8, y + 8, { width: box - 16 });
    rows.forEach((r, j) => {
      const ry = y + 34 + j * 26;
      doc
        .font('Helvetica')
        .fillColor(GREY)
        .text(r, x + 8, ry, { width: box - 16 });
      doc
        .moveTo(x + 8, ry + 18)
        .lineTo(x + box - 8, ry + 18)
        .strokeColor(LINE)
        .stroke();
    });
  });
  doc.y = y + 122;
  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor(GREY)
    .text('Please note any shortage or visible damage on this note at delivery.', left, doc.y, {
      width,
    });
  return finish(doc, title, n.number, null, done);
}
