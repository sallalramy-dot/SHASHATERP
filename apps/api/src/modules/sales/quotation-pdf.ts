import PDFDocument from 'pdfkit';
import { drawLogo } from '../../common/brand';

/**
 * Quotation PDF, laid out like SHASHAT's current quote (QT-571 "QT-25-502"
 * tab): company block with TRN, project name / project ID / quote ref, the
 * customer, the commercial terms, then No. | Model | Description | Qty | Price
 * with one price per lump-sum section, the project discount, VAT and the
 * total including VAT, the client-scope notes and "Your contact".
 *
 * The customer variant never contains a cost, a margin or a hidden line. The
 * internal variant adds them and is marked confidential.
 */

export interface PdfLine {
  model: string | null;
  description: string;
  quantity: string;
  uom: string;
  print_mode: 'show' | 'hidden';
  unit_price: string;
  line_total: string;
  unit_cost_delivered?: string;
  line_cost?: string;
}
export interface PdfSection {
  title: string;
  description: string | null;
  price_display: 'lump_sum' | 'itemized';
  lines: PdfLine[];
}
export interface PdfOption {
  name: string;
  description: string | null;
  discount_pct: string;
  discount_label: string | null;
  subtotal: string;
  discount_amount: string;
  net_total: string;
  vat_amount: string;
  grand_total: string;
  cost_ex_works?: string;
  cost_delivered?: string;
  price_ex_works?: string;
  margin_pct?: string | null;
  sections: PdfSection[];
}
export interface PdfData {
  variant: 'customer' | 'internal';
  watermark: string | null;
  company: {
    legal_name: string;
    vat_trn: string | null;
    address: Record<string, unknown>;
  };
  quotation: {
    number: string;
    revision: number;
    quote_date: string;
    valid_until: string;
    validity_days: number;
    currency: string;
    vat_rate: string;
    project_name: string;
    project_reference: string | null;
    customer_reference: string | null;
    incoterms: string | null;
    payment_terms: string | null;
    delivery_terms: string | null;
    warranty_terms: string | null;
    notes: string | null;
    contact_email: string | null;
    salesperson_name: string | null;
  };
  customer: {
    name: string;
    vat_trn: string | null;
    address: Record<string, unknown>;
    contact_name: string | null;
    contact_email: string | null;
    contact_phone: string | null;
  };
  options: PdfOption[];
}

const NAVY = '#13294b';
const GREY = '#667085';
const LINE = '#d0d5dd';

export function formatMoney(v: string | number) {
  return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
const qty = (v: string) =>
  Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 4 });
const pct = (v: string) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
const date = (v: string) =>
  new Date(`${v}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });

function addressLines(a: Record<string, unknown>): string[] {
  const s = (k: string) => (typeof a[k] === 'string' && a[k] ? (a[k] as string) : null);
  const cityLine = [s('city'), s('emirate'), s('country')].filter(Boolean).join(', ');
  return [s('line1'), s('line2'), s('poBox') && `P.O. Box ${s('poBox')}`, cityLine || null].filter(
    (x): x is string => !!x,
  );
}

export function quoteRef(q: PdfData['quotation'], option?: string, multiple = false) {
  const base = q.revision > 0 ? `${q.number} Rev ${q.revision}` : q.number;
  return multiple && option ? `${base} – ${option}` : base;
}

export function renderQuotationPdf(data: PdfData): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: 40, bottom: 50, left: 40, right: 40 },
    bufferPages: true,
    info: {
      Title: `${data.variant === 'internal' ? 'Costing sheet' : 'Quotation'} ${quoteRef(data.quotation)}`,
      Author: data.company.legal_name,
    },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const internal = data.variant === 'internal';
  const multiple = data.options.length > 1;
  data.options.forEach((option, i) => {
    if (i > 0) doc.addPage();
    renderOption(doc, data, option, internal, multiple);
  });

  // Footer and watermark on every page.
  const range = doc.bufferedPageRange();
  for (let p = range.start; p < range.start + range.count; p++) {
    doc.switchToPage(p);
    // The footer sits inside the bottom margin; without this PDFKit adds a blank page.
    doc.page.margins.bottom = 0;
    const bottom = doc.page.height - 30;
    doc
      .fontSize(7.5)
      .fillColor(GREY)
      .text(
        `${internal ? 'CONFIDENTIAL – internal costing, not for the customer · ' : ''}${quoteRef(
          data.quotation,
        )} · Page ${p - range.start + 1} of ${range.count}`,
        40,
        bottom,
        { width: doc.page.width - 80, align: 'center', lineBreak: false },
      );
    if (data.watermark) {
      doc.save();
      doc.rotate(-35, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc
        .fontSize(64)
        .fillColor('#b42318')
        .opacity(0.12)
        .text(data.watermark, 0, doc.page.height / 2 - 40, {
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

function renderOption(
  doc: PDFKit.PDFDocument,
  data: PdfData,
  option: PdfOption,
  internal: boolean,
  multiple: boolean,
) {
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const q = data.quotation;
  const c = data.company;

  // Company block
  const below = drawLogo(doc, left, 34);
  doc
    .fillColor(NAVY)
    .font('Helvetica-Bold')
    .fontSize(11)
    .text(c.legal_name, left, below, {
      width: width * 0.62,
    });
  const contact = [
    ...addressLines(c.address),
    [c.address.phone && `Tel: ${c.address.phone}`, c.address.mobile && `Mob: ${c.address.mobile}`]
      .filter(Boolean)
      .join('   '),
    c.address.email ? `Email: ${c.address.email}` : '',
    c.vat_trn ? `TRN: ${c.vat_trn}` : '',
  ].filter(Boolean);
  doc
    .font('Helvetica')
    .fontSize(8.5)
    .fillColor('#1c2430')
    .text(contact.join('\n'), {
      width: width * 0.62,
    });
  const afterCompany = doc.y;
  doc
    .font('Helvetica-Bold')
    .fontSize(internal ? 13 : 20)
    .fillColor(NAVY)
    .text(internal ? 'COSTING SHEET' : 'QUOTATION', left + width * 0.62, 42, {
      width: width * 0.38,
      align: 'right',
    });
  doc.y = Math.max(afterCompany, doc.y) + 10;
  rule(doc, left, width);

  // Project / reference block
  const kv = (rows: [string, string | null | undefined][], x: number, w: number, y: number) => {
    let yy = y;
    for (const [k, v] of rows) {
      if (!v) continue;
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(GREY).text(k, x, yy, { width: 78 });
      doc
        .font('Helvetica')
        .fillColor('#1c2430')
        .text(v, x + 80, yy, { width: w - 80 });
      yy = doc.y + 3;
    }
    return yy;
  };
  const top = doc.y + 8;
  const leftEnd = kv(
    [
      ['Project name', q.project_name],
      ['Project ID', q.project_reference],
      ['Quote ref', quoteRef(q, option.name, multiple)],
      ['Your ref', q.customer_reference],
      ['Date', date(q.quote_date)],
      ['Valid until', `${date(q.valid_until)} (${q.validity_days} days)`],
    ],
    left,
    width / 2 - 8,
    top,
  );
  const cust = data.customer;
  const rightEnd = kv(
    [
      ['To', cust.name],
      ['Address', addressLines(cust.address).join(', ') || null],
      ['Customer TRN', cust.vat_trn],
      [
        'Attention',
        [cust.contact_name, cust.contact_email, cust.contact_phone].filter(Boolean).join(' · ') ||
          null,
      ],
    ],
    left + width / 2 + 8,
    width / 2 - 8,
    top,
  );
  doc.y = Math.max(leftEnd, rightEnd) + 6;
  rule(doc, left, width);

  // Terms
  const terms = kv(
    [
      ['Incoterms', q.incoterms],
      ['Payment', q.payment_terms],
      ['Validity', `${q.validity_days} days`],
      ['Delivery', q.delivery_terms],
      ['Warranty', q.warranty_terms],
    ],
    left,
    width,
    doc.y + 8,
  );
  doc.y = terms + 6;

  if (multiple || option.description) {
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor(NAVY)
      .text(option.name, left, doc.y + 4, { width });
    if (option.description)
      doc.font('Helvetica').fontSize(8.5).fillColor('#1c2430').text(option.description, { width });
    doc.moveDown(0.4);
  }

  // Line table
  const cols = internal
    ? [
        { key: 'no', title: 'No.', w: 24, align: 'left' as const },
        { key: 'model', title: 'Model', w: 82, align: 'left' as const },
        { key: 'desc', title: 'Description', w: 150, align: 'left' as const },
        { key: 'qty', title: 'Qty', w: 36, align: 'right' as const },
        { key: 'cost', title: 'Unit cost', w: 60, align: 'right' as const },
        { key: 'lcost', title: 'Line cost', w: 62, align: 'right' as const },
        { key: 'price', title: `Price (${q.currency})`, w: 70, align: 'right' as const },
        { key: 'margin', title: 'Margin', w: width - 484, align: 'right' as const },
      ]
    : [
        { key: 'no', title: 'No.', w: 28, align: 'left' as const },
        { key: 'model', title: 'Model', w: 110, align: 'left' as const },
        {
          key: 'desc',
          title: 'Description',
          w: width - 28 - 110 - 50 - 90,
          align: 'left' as const,
        },
        { key: 'qty', title: 'Quantity', w: 50, align: 'right' as const },
        { key: 'price', title: `Price (${q.currency})`, w: 90, align: 'right' as const },
      ];

  const row = (cells: Record<string, string>, opts: { bold?: boolean; fill?: string } = {}) => {
    doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5);
    const h =
      Math.max(
        ...cols.map((col) => doc.heightOfString(cells[col.key] ?? '', { width: col.w - 6 })),
      ) + 8;
    if (doc.y + h > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      header();
    }
    const y = doc.y;
    if (opts.fill) doc.rect(left, y, width, h).fill(opts.fill);
    let x = left;
    doc.fillColor('#1c2430');
    for (const col of cols) {
      doc.text(cells[col.key] ?? '', x + 3, y + 4, { width: col.w - 6, align: col.align });
      x += col.w;
    }
    doc
      .moveTo(left, y + h)
      .lineTo(left + width, y + h)
      .strokeColor(LINE)
      .lineWidth(0.5)
      .stroke();
    doc.y = y + h;
  };
  const header = () => {
    const cells: Record<string, string> = {};
    for (const col of cols) cells[col.key] = col.title;
    doc.y += 2;
    const y = doc.y;
    doc.rect(left, y, width, 18).fill(NAVY);
    let x = left;
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#ffffff');
    for (const col of cols) {
      doc.text(col.title, x + 3, y + 5, { width: col.w - 6, align: col.align });
      x += col.w;
    }
    doc.y = y + 18;
  };

  header();
  let n = 0;
  for (const s of option.sections) {
    const sectionTotal = s.lines.reduce((sum, l) => sum + Number(l.line_total), 0);
    const lump = s.price_display === 'lump_sum';
    row(
      {
        desc: s.title + (s.description ? `\n${s.description}` : ''),
        price: lump ? formatMoney(sectionTotal) : '',
        ...(internal && {
          lcost: formatMoney(s.lines.reduce((x, l) => x + Number(l.line_cost ?? 0), 0)),
        }),
      },
      { bold: true, fill: '#f2f4f7' },
    );
    for (const l of s.lines) {
      if (l.print_mode === 'hidden' && !internal) continue;
      n += 1;
      const lineCost = Number(l.line_cost ?? 0);
      row({
        no: String(n),
        model: l.model ?? '',
        desc: (internal && l.print_mode === 'hidden' ? '[hidden on quote] ' : '') + l.description,
        qty: `${qty(l.quantity)}${l.uom && l.uom !== 'EA' ? ` ${l.uom}` : ''}`,
        price: lump && !internal ? '' : formatMoney(l.line_total),
        ...(internal && {
          cost: formatMoney(l.unit_cost_delivered ?? 0),
          lcost: formatMoney(lineCost),
          margin:
            Number(l.line_total) > 0
              ? pct(String(((Number(l.line_total) - lineCost) / Number(l.line_total)) * 100))
              : '',
        }),
      });
    }
  }

  // Totals
  const totals: [string, string, boolean?][] = [];
  const hasDiscount = Number(option.discount_amount) > 0;
  totals.push([hasDiscount ? 'Total' : 'Total amount', formatMoney(option.subtotal)]);
  if (hasDiscount) {
    totals.push([
      option.discount_label?.trim() || `Special project discount ${pct(option.discount_pct)}`,
      `– ${formatMoney(option.discount_amount)}`,
    ]);
    totals.push(['Total amount after discount', formatMoney(option.net_total)]);
  }
  totals.push([`VAT ${pct(q.vat_rate)}`, formatMoney(option.vat_amount)]);
  totals.push([
    `Total amount including VAT (${q.currency})`,
    formatMoney(option.grand_total),
    true,
  ]);
  doc.y += 4;
  for (const [label, value, strong] of totals) {
    if (doc.y + 16 > doc.page.height - doc.page.margins.bottom) doc.addPage();
    const y = doc.y;
    doc
      .font(strong ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(strong ? 10 : 9)
      .fillColor(strong ? NAVY : '#1c2430')
      .text(label, left, y, { width: width - 100, align: 'right' });
    doc.text(value, left + width - 95, y, { width: 92, align: 'right' });
    doc.y = Math.max(doc.y, y + 14);
  }

  if (internal) {
    doc.moveDown(0.8);
    const summary: [string, string][] = [
      ['COGS (ex works)', formatMoney(option.cost_ex_works ?? 0)],
      [
        'Shipping & customs estimate',
        formatMoney(Number(option.cost_delivered ?? 0) - Number(option.cost_ex_works ?? 0)),
      ],
      ['COGS incl. shipping & customs', formatMoney(option.cost_delivered ?? 0)],
      ['Price ex works', formatMoney(option.price_ex_works ?? 0)],
      [
        'Project profit (after discount)',
        formatMoney(Number(option.net_total) - Number(option.cost_delivered ?? 0)),
      ],
      ['Gross margin (after discount)', option.margin_pct ? pct(option.margin_pct) : '–'],
    ];
    for (const [k, v] of summary) {
      const y = doc.y;
      doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(k, left, y, { width: 200 });
      doc.fillColor('#1c2430').text(v, left + 200, y, { width: 100, align: 'right' });
      doc.y = Math.max(doc.y, y + 12);
    }
  }

  if (q.notes) {
    doc.moveDown(0.8);
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor(GREY).text('Notes', left, doc.y, { width });
    doc.font('Helvetica').fillColor('#1c2430').text(q.notes, { width });
  }
  doc.moveDown(0.8);
  const contactLine = [q.salesperson_name, q.contact_email].filter(Boolean).join(' · ');
  if (contactLine) {
    doc
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .fillColor(GREY)
      .text('Your contact: ', left, doc.y, { continued: true, width });
    doc.font('Helvetica').fillColor('#1c2430').text(contactLine);
  }
}

function rule(doc: PDFKit.PDFDocument, left: number, width: number) {
  doc
    .moveTo(left, doc.y)
    .lineTo(left + width, doc.y)
    .strokeColor(LINE)
    .lineWidth(0.7)
    .stroke();
}
