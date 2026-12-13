import {
  C,
  M,
  addressLines,
  addressText,
  block,
  cards,
  contactLine,
  createDoc,
  day,
  ensure,
  finish,
  kicker,
  logo,
  money,
  newPage,
  pct,
  pixels,
  qty,
  type Column,
  type Row,
  type Running,
  table,
  termTiles,
  titleBand,
  totals,
} from '../../common/doc-kit';

/**
 * Quotation PDF in the "Signature" design.
 *
 * Customer copy: a navy cover (project, customer, key facts), a "proposal at
 * a glance" page (summary, options with the recommended one marked, key
 * figures, why SHASHAT, references) when there is something to put on it, a
 * price schedule per option (sections with one lump-sum price, special
 * discount, VAT 5 %, total including VAT), then terms, scope notes and an
 * acceptance block the customer signs and returns with the PO.
 *
 * Internal copy (costing sheet): no cover, cost, margin and hidden lines
 * shown, marked confidential on every page. The customer copy never contains
 * a cost, a margin or a hidden line.
 */

export interface PdfLine {
  model: string | null;
  /** SHASHAT part number of an own product, printed under the model. */
  part_number?: string | null;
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
  /** Marked "Recommended" on the summary page. */
  recommended?: boolean;
  /** Key figures, one "Label: value" per line (e.g. "Pixel pitch: 1.5 mm"). */
  highlights?: string | null;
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
  /** Company-wide proposal content from the quotation defaults. */
  proposal?: {
    why_us: string | null;
    references: string | null;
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
    /** Short proposal summary printed on the summary page. */
    summary?: string | null;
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

export const formatMoney = money;

export function quoteRef(q: PdfData['quotation'], option?: string, multiple = false) {
  const base = q.revision > 0 ? `${q.number} Rev ${q.revision}` : q.number;
  return multiple && option ? `${base} – ${option}` : base;
}

/** "Label: value" lines. A line without a colon is a label with no value. */
export function pairs(text: string | null | undefined): [string, string][] {
  return (text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const i = l.search(/[:|–—]/);
      return i > 0 ? [l.slice(0, i).trim(), l.slice(i + 1).trim()] : ([l, ''] as [string, string]);
    });
}
/** "Project | Location | Detail" lines. */
export function references(text: string | null | undefined): string[][] {
  return (text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split('|').map((x) => x.trim()));
}

export function renderQuotationPdf(data: PdfData): Promise<Buffer> {
  const internal = data.variant === 'internal';
  const q = data.quotation;
  const ref = quoteRef(q);
  const { doc, done } = createDoc(
    `${internal ? 'Costing sheet' : 'Quotation'} ${ref}`,
    data.company.legal_name,
  );
  const r: Running = { ref: `${ref}  ·  ${q.project_name}` };

  if (internal) {
    costingSheet(doc, data, r);
    return finish(doc, done, {
      company: data.company,
      watermark: data.watermark,
      note: 'CONFIDENTIAL – internal costing, not for the customer',
    });
  }

  cover(doc, data);
  let n = 1;
  if (hasSummary(data)) summaryPage(doc, data, r, n++);
  const multiple = data.options.length > 1;
  for (const o of data.options) schedule(doc, data, o, r, n, multiple);
  n++;
  closing(doc, data, r, n);
  return finish(doc, done, { company: data.company, watermark: data.watermark, skipFirst: true });
}

// ---------------------------------------------------------------------------
// Cover
// ---------------------------------------------------------------------------

function cover(doc: PDFKit.PDFDocument, d: PdfData) {
  const W = doc.page.width;
  const H = doc.page.height;
  const q = d.quotation;
  const c = d.customer;
  doc.rect(0, 0, W, H).fill(C.navyDeep);
  doc.rect(0, 0, W, 560).fill(C.navy);
  pixels(doc, W - 300, 70, 26, 34, 8, 3.2, 'left');
  logo(doc, M, 52, 34, true);

  doc
    .font('SB')
    .fontSize(8.5)
    .fillColor(C.orangeLight)
    .text('PROPOSAL & QUOTATION', M, 270, { characterSpacing: 2.4, lineBreak: false });
  doc.font('D').fontSize(34);
  // Long project names step down so the title stays within the panel.
  let size = 34;
  while (size > 20 && doc.fontSize(size).heightOfString(q.project_name, { width: 330 }) > 150)
    size -= 2;
  doc.fontSize(size).fillColor(C.white).text(q.project_name, M, 292, { width: 330, lineGap: -2 });
  doc.rect(M, doc.y + 14, 56, 4).fill(C.orange);
  const prepared = [
    c.contact_name && `Attention: ${c.contact_name}`,
    addressText(c.address) || null,
    c.vat_trn && `Customer TRN ${c.vat_trn}`,
  ].filter((x): x is string => !!x);
  doc
    .font('R')
    .fontSize(11)
    .fillColor(C.bandText)
    .text(`Prepared for ${c.name}`, M, doc.y + 32, { width: 380 });
  doc.fontSize(9).fillColor(C.bandLabel).text(prepared.join('\n'), { width: 380, lineGap: 1.5 });

  const lowest = Math.min(...d.options.map((o) => Number(o.grand_total)));
  const facts: [string, string][] = [
    ['Quote reference', quoteRef(q)],
    ['Date', day(q.quote_date)],
    ['Valid until', day(q.valid_until)],
    [
      d.options.length > 1 ? 'From (incl. VAT)' : 'Total (incl. VAT)',
      `${q.currency} ${money(lowest)}`,
    ],
  ];
  const fw = (W - 2 * M) / 4;
  facts.forEach(([k, v], i) => {
    const x = M + i * fw;
    if (i > 0)
      doc
        .moveTo(x - 10, 600)
        .lineTo(x - 10, 646)
        .lineWidth(0.6)
        .strokeColor('#2A3F63')
        .stroke();
    doc
      .font('M')
      .fontSize(7)
      .fillColor(C.bandLabel)
      .text(k.toUpperCase(), x, 602, { width: fw - 14, characterSpacing: 1, lineBreak: false });
    doc
      .font('SB')
      .fontSize(i === 3 ? 12 : 11)
      .fillColor(i === 3 ? C.orangeLight : C.white)
      .text(v, x, 620, { width: fw - 14 });
  });

  const co = d.company;
  doc
    .font('R')
    .fontSize(8)
    .fillColor(C.bandLabel)
    .text([co.legal_name, ...addressLines(co.address)].join('  ·  '), M, H - 94, {
      width: W - 2 * M,
      lineBreak: false,
    });
  doc.text(
    [contactLine(co.address), co.vat_trn && `TRN ${co.vat_trn}`].filter(Boolean).join('  ·  '),
    M,
    H - 80,
    { width: W - 2 * M, lineBreak: false },
  );
  pixels(doc, M, H - 52, 40, 1, 6, 3, 'right');
}

// ---------------------------------------------------------------------------
// Proposal at a glance
// ---------------------------------------------------------------------------

function hasSummary(d: PdfData) {
  return !!(
    d.quotation.summary?.trim() ||
    d.options.length > 1 ||
    d.options.some((o) => pairs(o.highlights).length) ||
    pairs(d.proposal?.why_us).length ||
    references(d.proposal?.references).length
  );
}

function h1(doc: PDFKit.PDFDocument, text: string, y?: number) {
  const width = doc.page.width - 2 * M;
  doc
    .font('D')
    .fontSize(22)
    .fillColor(C.navy)
    .text(text, M, y ?? doc.y, { width });
}
function h2(doc: PDFKit.PDFDocument, text: string, r: Running, need = 60) {
  ensure(doc, need, r);
  doc
    .font('SB')
    .fontSize(12)
    .fillColor(C.navy)
    .text(text, M, doc.y, { width: doc.page.width - 2 * M });
  doc.y += 10;
}

function summaryPage(doc: PDFKit.PDFDocument, d: PdfData, r: Running, n: number) {
  newPage(doc, r);
  const W = doc.page.width;
  const w = W - 2 * M;
  const q = d.quotation;
  kicker(doc, `${String(n).padStart(2, '0')}  Summary`, M, doc.y + 6);
  h1(doc, 'Proposal at a glance', doc.y + 24);
  if (q.summary?.trim()) {
    doc
      .font('L')
      .fontSize(11)
      .fillColor(C.ink)
      .text(q.summary.trim(), M, doc.y + 10, { width: w, lineGap: 3.5 });
  }
  doc.y += 22;

  const multiple = d.options.length > 1;
  // Key figures: tiles for one option, a comparison table for several.
  if (!multiple) {
    const tiles = pairs(d.options[0]?.highlights).slice(0, 8);
    const tw = (w - 3 * 10) / 4;
    for (let i = 0; i < tiles.length; i += 4) {
      ensure(doc, 80, r);
      const y = doc.y;
      tiles.slice(i, i + 4).forEach(([label, value], j) => {
        const x = M + j * (tw + 10);
        doc.rect(x, y, tw, 66).fill(C.ground);
        doc.rect(x, y, 3, 66).fill(C.orange);
        const big = value || label;
        let size = 15;
        doc.font('D');
        while (size > 9 && doc.fontSize(size).widthOfString(big) > tw - 22) size -= 0.5;
        doc
          .fontSize(size)
          .fillColor(C.navy)
          .text(big, x + 14, y + 18, { width: tw - 22, lineBreak: false, ellipsis: true });
        if (value)
          doc
            .font('R')
            .fontSize(7.5)
            .fillColor(C.grey)
            .text(label, x + 14, y + 44, { width: tw - 22, lineBreak: false, ellipsis: true });
      });
      doc.y = y + 76;
    }
    if (tiles.length) doc.y += 14;
  } else {
    h2(doc, 'Your options', r, 150);
    const ow = (w - 12) / 2;
    for (let i = 0; i < d.options.length; i += 2) {
      ensure(doc, 126, r);
      const y = doc.y + 6;
      d.options.slice(i, i + 2).forEach((o, j) => {
        const x = M + j * (ow + 12);
        const rec = !!o.recommended;
        doc
          .roundedRect(x, y, ow, 108, 6)
          .lineWidth(rec ? 1.4 : 0.8)
          .strokeColor(rec ? C.navy : C.line)
          .stroke();
        if (rec) {
          doc.roundedRect(x + ow - 96, y - 9, 84, 18, 9).fill(C.orange);
          doc
            .font('SB')
            .fontSize(7)
            .fillColor(C.white)
            .text('RECOMMENDED', x + ow - 96, y - 3.5, {
              width: 84,
              align: 'center',
              characterSpacing: 0.8,
              lineBreak: false,
            });
        }
        doc
          .font('SB')
          .fontSize(10)
          .fillColor(C.orange)
          .text(o.name, x + 16, y + 16, { width: ow - 120, lineBreak: false, ellipsis: true });
        if (o.description)
          doc
            .font('R')
            .fontSize(8.5)
            .fillColor(C.ink)
            .text(o.description, x + 16, y + 32, { width: ow - 32, height: 30, ellipsis: true });
        doc
          .font('M')
          .fontSize(7)
          .fillColor(C.grey)
          .text('TOTAL INCLUDING VAT', x + 16, y + 64, { characterSpacing: 0.8, lineBreak: false });
        doc
          .font('D')
          .fontSize(16)
          .fillColor(C.navy)
          .text(`${q.currency} ${money(o.grand_total)}`, x + 16, y + 76, { lineBreak: false });
      });
      doc.y = y + 126;
    }
    const labels = [...new Set(d.options.flatMap((o) => pairs(o.highlights).map(([k]) => k)))];
    if (labels.length) {
      h2(doc, 'Options compared', r, 80);
      const c0 = Math.min(160, w * 0.3);
      const cw = (w - c0) / d.options.length;
      const cols: Column[] = [
        { key: 'k', title: '', w: c0 },
        ...d.options.map((o, i) => ({ key: `o${i}`, title: o.name, w: cw })),
      ];
      const rows: Row[] = labels.map((k) => ({
        cells: Object.fromEntries([
          ['k', k],
          ...d.options.map((o, i) => [
            `o${i}`,
            pairs(o.highlights).find(([l]) => l === k)?.[1] ?? '–',
          ]),
        ]),
      }));
      rows.push({
        cells: Object.fromEntries([
          ['k', 'Total incl. VAT'],
          ...d.options.map((o, i) => [`o${i}`, `${q.currency} ${money(o.grand_total)}`]),
        ]),
        kind: 'section',
      });
      table(doc, cols, rows, r, { descKey: 'k' });
      doc.y += 22;
    }
  }

  const why = pairs(d.proposal?.why_us);
  if (why.length) {
    h2(doc, 'Why SHASHAT', r, 90);
    const cw = (w - 2 * 16) / 3;
    for (let i = 0; i < why.length; i += 3) {
      const set = why.slice(i, i + 3);
      doc.font('R').fontSize(8.5);
      const h =
        Math.max(...set.map(([, t]) => doc.heightOfString(t, { width: cw, lineGap: 1.5 }))) + 34;
      ensure(doc, h, r);
      const y = doc.y;
      set.forEach(([title, text], j) => {
        const x = M + j * (cw + 16);
        doc.rect(x, y, 18, 3).fill(C.orange);
        doc
          .font('SB')
          .fontSize(10)
          .fillColor(C.ink)
          .text(title, x, y + 11, { width: cw });
        doc
          .font('R')
          .fontSize(8.5)
          .fillColor(C.grey)
          .text(text, x, doc.y + 3, { width: cw, lineGap: 1.5 });
      });
      doc.y = y + h + 6;
    }
    doc.y += 10;
  }

  const refs = references(d.proposal?.references);
  if (refs.length) {
    h2(doc, 'Selected references', r, 70);
    for (const [project, place, detail] of refs) {
      ensure(doc, 22, r);
      const y = doc.y;
      doc
        .font('M')
        .fontSize(8.5)
        .fillColor(C.ink)
        .text(project ?? '', M, y + 6, { width: w * 0.46, lineBreak: false, ellipsis: true });
      doc
        .font('R')
        .fillColor(C.grey)
        .text(place ?? '', M + w * 0.48, y + 6, {
          width: w * 0.2,
          lineBreak: false,
          ellipsis: true,
        })
        .text(detail ?? '', M + w * 0.68, y + 6, {
          width: w * 0.32,
          align: 'right',
          lineBreak: false,
          ellipsis: true,
        });
      doc
        .moveTo(M, y + 22)
        .lineTo(M + w, y + 22)
        .lineWidth(0.5)
        .strokeColor(C.line)
        .stroke();
      doc.y = y + 22;
    }
  }
}

// ---------------------------------------------------------------------------
// Price schedule
// ---------------------------------------------------------------------------

function scheduleRows(o: PdfOption, internal: boolean): Row[] {
  const rows: Row[] = [];
  o.sections.forEach((s, i) => {
    const lump = s.price_display === 'lump_sum';
    const total = s.lines.reduce((sum, l) => sum + Number(l.line_total), 0);
    const cost = s.lines.reduce((sum, l) => sum + Number(l.line_cost ?? 0), 0);
    rows.push({
      kind: 'section',
      cells: {
        no: String(i + 1).padStart(2, '0'),
        desc: s.title,
        price: lump || internal ? money(total) : '',
        ...(internal && { lcost: money(cost) }),
      },
      sub: s.description,
    });
    let k = 0;
    for (const l of s.lines) {
      if (l.print_mode === 'hidden' && !internal) continue;
      k += 1;
      const lineCost = Number(l.line_cost ?? 0);
      rows.push({
        cells: {
          no: `${i + 1}.${k}`,
          model: [l.model, l.part_number && l.part_number !== l.model ? l.part_number : null]
            .filter(Boolean)
            .join('\n'),
          desc: (internal && l.print_mode === 'hidden' ? '[hidden on quote] ' : '') + l.description,
          // "each" is the default unit and is not printed.
          qty: `${qty(l.quantity)}${l.uom && l.uom !== 'EA' && l.uom !== 'pcs' ? ` ${l.uom}` : ''}`,
          price: lump && !internal ? '' : money(l.line_total),
          ...(internal && {
            cost: money(l.unit_cost_delivered ?? 0),
            lcost: money(lineCost),
            margin:
              Number(l.line_total) > 0
                ? pct(((Number(l.line_total) - lineCost) / Number(l.line_total)) * 100)
                : '',
          }),
        },
      });
    }
  });
  return rows;
}

function optionTotals(doc: PDFKit.PDFDocument, q: PdfData['quotation'], o: PdfOption, r: Running) {
  const rows: [string, string, boolean?][] = [];
  const hasDiscount = Number(o.discount_amount) > 0;
  rows.push([hasDiscount ? 'Subtotal' : 'Total excluding VAT', money(o.subtotal)]);
  if (hasDiscount) {
    rows.push([
      o.discount_label?.trim() || `Special project discount ${pct(o.discount_pct)}`,
      `– ${money(o.discount_amount)}`,
      true,
    ]);
    rows.push(['Total after discount', money(o.net_total)]);
  }
  rows.push([`VAT ${pct(q.vat_rate)}`, money(o.vat_amount)]);
  totals(doc, rows, [`Total including VAT (${q.currency})`, money(o.grand_total)], r);
}

function schedule(
  doc: PDFKit.PDFDocument,
  d: PdfData,
  o: PdfOption,
  r: Running,
  n: number,
  multiple: boolean,
) {
  newPage(doc, r);
  const w = doc.page.width - 2 * M;
  const q = d.quotation;
  kicker(
    doc,
    `${String(n).padStart(2, '0')}  Price schedule${multiple ? `  ·  ${o.name}` : ''}`,
    M,
    doc.y + 6,
  );
  h1(doc, multiple ? o.name : q.project_name, doc.y + 24);
  if (o.description)
    doc
      .font('R')
      .fontSize(10)
      .fillColor(C.grey)
      .text(o.description, M, doc.y + 4, { width: w });
  doc.y += 18;
  const cols: Column[] = [
    { key: 'no', title: 'No.', w: 36 },
    { key: 'model', title: 'Model', w: 82 },
    { key: 'desc', title: 'Description', w: w - 36 - 82 - 46 - 100 },
    { key: 'qty', title: 'Qty', w: 46, align: 'right' },
    { key: 'price', title: `Amount (${q.currency})`, w: 100, align: 'right' },
  ];
  table(doc, cols, scheduleRows(o, false), r);
  optionTotals(doc, q, o, r);
}

// ---------------------------------------------------------------------------
// Terms and acceptance
// ---------------------------------------------------------------------------

function closing(doc: PDFKit.PDFDocument, d: PdfData, r: Running, n: number) {
  const W = doc.page.width;
  const w = W - 2 * M;
  const q = d.quotation;
  newPage(doc, r);
  kicker(doc, `${String(n).padStart(2, '0')}  Terms and acceptance`, M, doc.y + 6);
  h1(doc, 'Commercial terms', doc.y + 24);
  doc.y += 14;
  termTiles(
    doc,
    [
      ['Incoterms', q.incoterms],
      ['Payment', q.payment_terms],
      ['Validity', `${q.validity_days} days, until ${day(q.valid_until)}`],
      ['Delivery', q.delivery_terms],
      ['Warranty', q.warranty_terms],
      ['Your reference', q.customer_reference],
      ['Project ID', q.project_reference],
    ],
    r,
  );
  if (q.notes?.trim()) block(doc, 'Scope and notes', q.notes.trim(), r, { bullets: true });

  // Acceptance: the customer ticks an option, signs and returns it with the PO.
  const multiple = d.options.length > 1;
  const boxH = 150 + (multiple ? Math.ceil(d.options.length / 2) * 18 : 0);
  doc.y += 8;
  ensure(doc, boxH + 50, r);
  const y = doc.y;
  doc.roundedRect(M, y, w, boxH, 8).lineWidth(1).strokeColor(C.navy).stroke();
  doc
    .font('D')
    .fontSize(15)
    .fillColor(C.navy)
    .text('Ready to proceed?', M + 20, y + 18);
  const email = q.contact_email ?? (d.company.address.email as string | undefined) ?? null;
  doc
    .font('R')
    .fontSize(9)
    .fillColor(C.grey)
    .text(
      `Sign and stamp this page and send it with your purchase order${
        email ? ` to ${email}` : ''
      }. We confirm every order with an order acknowledgement.`,
      M + 20,
      y + 40,
      { width: w - 40 },
    );
  let oy = y + 74;
  if (multiple) {
    d.options.forEach((o, i) => {
      const x = M + 20 + (i % 2) * ((w - 40) / 2);
      if (i % 2 === 0 && i > 0) oy += 18;
      doc.rect(x, oy, 10, 10).lineWidth(0.8).strokeColor(C.navy).stroke();
      doc
        .font('M')
        .fontSize(8.5)
        .fillColor(C.ink)
        .text(`${o.name}  ·  ${q.currency} ${money(o.grand_total)}`, x + 17, oy + 1, {
          width: (w - 40) / 2 - 24,
          lineBreak: false,
          ellipsis: true,
        });
    });
    oy += 18;
  } else {
    doc
      .font('M')
      .fontSize(9)
      .fillColor(C.ink)
      .text(
        `Accepted: ${quoteRef(q)}, total ${q.currency} ${money(d.options[0]?.grand_total ?? 0)} including VAT`,
        M + 20,
        oy,
        { width: w - 40 },
      );
    oy += 14;
  }
  const fw = (w - 40 - 3 * 16) / 4;
  ['Name', 'Position', 'Signature', 'Date and company stamp'].forEach((k, i) => {
    const x = M + 20 + i * (fw + 16);
    doc
      .moveTo(x, y + boxH - 30)
      .lineTo(x + fw, y + boxH - 30)
      .lineWidth(0.6)
      .strokeColor(C.soft)
      .stroke();
    doc
      .font('R')
      .fontSize(7.5)
      .fillColor(C.grey)
      .text(k, x, y + boxH - 24, { width: fw, lineBreak: false });
  });
  doc.y = y + boxH + 18;

  const contact = [
    q.salesperson_name,
    email,
    typeof d.company.address.phone === 'string' ? d.company.address.phone : null,
  ]
    .filter(Boolean)
    .join('  ·  ');
  if (contact) {
    doc.font('SB').fontSize(9).fillColor(C.navy).text('Your contact', M, doc.y);
    doc
      .font('R')
      .fontSize(9)
      .fillColor(C.ink)
      .text(contact, M, doc.y + 2, { width: w });
  }
}

// ---------------------------------------------------------------------------
// Internal costing sheet
// ---------------------------------------------------------------------------

function costingSheet(doc: PDFKit.PDFDocument, d: PdfData, r: Running) {
  const q = d.quotation;
  const w = doc.page.width - 2 * M;
  const y = titleBand(doc, {
    title: 'Costing sheet',
    number: quoteRef(q),
    facts: [
      ['Date', day(q.quote_date)],
      ['Valid until', day(q.valid_until)],
      ['Currency', q.currency],
    ],
  });
  cards(doc, y, [
    {
      label: 'Customer',
      lines: [d.customer.name, addressText(d.customer.address)].filter(Boolean),
    },
    {
      label: 'Project',
      rows: [
        ['Project', q.project_name],
        ['Project ID', q.project_reference],
        ['Your ref', q.customer_reference],
      ],
    },
  ]);
  const cols: Column[] = [
    { key: 'no', title: 'No.', w: 30 },
    { key: 'model', title: 'Model', w: 66 },
    { key: 'desc', title: 'Description', w: w - 30 - 66 - 34 - 58 - 62 - 66 - 48 },
    { key: 'qty', title: 'Qty', w: 34, align: 'right' },
    { key: 'cost', title: 'Unit cost', w: 58, align: 'right' },
    { key: 'lcost', title: 'Line cost', w: 62, align: 'right' },
    { key: 'price', title: `Price ${q.currency}`, w: 66, align: 'right' },
    { key: 'margin', title: 'Margin', w: 48, align: 'right' },
  ];
  d.options.forEach((o, i) => {
    if (i > 0) newPage(doc, r);
    ensure(doc, 90, r);
    doc.font('SB').fontSize(12).fillColor(C.navy).text(o.name, M, doc.y, { width: w });
    doc.y += 8;
    table(doc, cols, scheduleRows(o, true), r, { size: 8 });
    optionTotals(doc, q, o, r);
    const cost = Number(o.cost_delivered ?? 0);
    const summary: [string, string][] = [
      ['COGS (ex works)', money(o.cost_ex_works ?? 0)],
      ['Shipping & customs estimate', money(cost - Number(o.cost_ex_works ?? 0))],
      ['COGS incl. shipping & customs', money(cost)],
      ['Price ex works', money(o.price_ex_works ?? 0)],
      ['Project profit (after discount)', money(Number(o.net_total) - cost)],
      ['Gross margin (after discount)', o.margin_pct ? pct(o.margin_pct) : '–'],
    ];
    ensure(doc, summary.length * 15 + 30, r);
    doc.font('SB').fontSize(10).fillColor(C.navy).text('Cost and margin', M, doc.y);
    doc.y += 6;
    for (const [k, v] of summary) {
      const yy = doc.y;
      doc.font('R').fontSize(8.5).fillColor(C.grey).text(k, M, yy, { width: 200 });
      doc.fillColor(C.ink).text(v, M + 200, yy, { width: 100, align: 'right' });
      doc.y = yy + 15;
    }
  });
}
