import {
  C,
  M,
  addressText,
  block,
  cards,
  createDoc,
  day,
  finish,
  money,
  qty,
  signatures,
  smallPrint,
  type Column,
  type Row,
  type Running,
  table,
  termTiles,
  titleBand,
  totals,
  unitPrice,
} from '../../common/doc-kit';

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

/** Dates on documents: a date column as is, a timestamp in Dubai time. */
export const pdfDay = day;

function customerLines(c: CustomerBlock | null, contact: string | null) {
  if (!c) return [];
  return [
    `${c.name} (${c.code})`,
    ...(addressText(c.billing_address) ? [addressText(c.billing_address)] : []),
    ...(c.vat_trn ? [`Customer TRN ${c.vat_trn}`] : []),
    ...(contact ? [`Attn: ${contact}`] : []),
  ];
}

export function renderAcknowledgementPdf(d: AcknowledgementPdfData): Promise<Buffer> {
  const o = d.order;
  const { doc, done } = createDoc(`Order acknowledgement ${o.number}`, d.company.legal_name);
  const r: Running = { ref: `Order acknowledgement ${o.number}` };
  const width = doc.page.width - 2 * M;
  const cur = o.currency;
  const y = titleBand(doc, {
    title: 'Order acknowledgement',
    number: o.number,
    facts: [
      ['Date', day(o.order_date)],
      ...(o.customer_po_number ? [['Your PO', o.customer_po_number] as [string, string]] : []),
      ['Our quotation', o.quotation_ref],
    ],
  });
  cards(doc, y, [
    { label: 'Customer', lines: customerLines(d.customer, d.contactName) },
    {
      label: 'Order',
      rows: [
        ['PO date', o.customer_po_date && day(o.customer_po_date)],
        ['Option', o.option_name],
        ['Project', o.project_name],
        ['Project ID', o.project_reference],
        ['Requested delivery', o.requested_delivery && day(o.requested_delivery)],
      ],
    },
  ]);
  doc
    .font('R')
    .fontSize(9)
    .fillColor(C.ink)
    .text(
      `Thank you for your purchase order${o.customer_po_number ? ` ${o.customer_po_number}` : ''}. We confirm that we have accepted it on the terms below.`,
      M,
      doc.y,
      { width },
    );
  doc.y += 12;

  const cols: Column[] = [
    { key: 'no', title: 'No.', w: 34 },
    { key: 'model', title: 'Model', w: 78 },
    { key: 'desc', title: 'Description', w: width - 34 - 78 - 52 - 76 - 92 },
    { key: 'qty', title: 'Qty', w: 52, align: 'right' },
    { key: 'unit', title: 'Unit price', w: 76, align: 'right' },
    { key: 'price', title: `Amount (${cur})`, w: 92, align: 'right' },
  ];
  const rows: Row[] = [];
  d.sections.forEach((s, i) => {
    const lump = s.price_display === 'lump_sum';
    rows.push({
      kind: 'section',
      cells: {
        no: String(i + 1).padStart(2, '0'),
        desc: s.title,
        price: lump ? money(s.total) : '',
      },
      sub: s.description,
    });
    let k = 0;
    for (const l of s.lines) {
      if (l.print_mode === 'hidden') continue;
      k += 1;
      rows.push({
        cells: {
          no: `${i + 1}.${k}`,
          model: l.model ?? '',
          desc: l.description,
          qty: `${qty(l.quantity)} ${l.uom}`,
          unit: lump ? '' : unitPrice(l.unit_price),
          price: lump ? '' : money(l.line_total),
        },
      });
    }
  });
  table(doc, cols, rows, r);

  const sums: [string, string, boolean?][] = [];
  if (Number(o.discount_amount) > 0)
    sums.push(['Subtotal', money(o.subtotal)], ['Discount', `– ${money(o.discount_amount)}`, true]);
  sums.push(
    ['Total excluding VAT', money(o.net_total)],
    [`VAT ${Number(o.vat_rate)}%`, money(o.vat_amount)],
  );
  totals(doc, sums, [`Total including VAT (${cur})`, money(o.grand_total)], r);

  doc.y += 6;
  termTiles(
    doc,
    [
      ['Incoterms', o.incoterms],
      ['Payment', o.payment_terms],
      ['Delivery', o.delivery_terms],
      ['Warranty', o.warranty_terms],
    ],
    r,
  );
  if (o.notes) block(doc, 'Notes', o.notes, r);
  smallPrint(
    doc,
    'Please check this acknowledgement against your purchase order and tell us promptly of any difference.',
    r,
  );
  if (d.footer) smallPrint(doc, d.footer, r);
  return finish(doc, done, { company: d.company, watermark: d.watermark });
}

export function renderDeliveryNotePdf(d: DeliveryNotePdfData): Promise<Buffer> {
  const n = d.note;
  const { doc, done } = createDoc(`Delivery note ${n.number}`, d.company.legal_name);
  const r: Running = { ref: `Delivery note ${n.number}` };
  const width = doc.page.width - 2 * M;
  const y = titleBand(doc, {
    title: 'Delivery note',
    number: n.number,
    facts: [
      ['Date', day(n.date)],
      ...(n.sales_order_number ? [['Sales order', n.sales_order_number] as [string, string]] : []),
      ...(n.customer_po_number ? [['Your PO', n.customer_po_number] as [string, string]] : []),
    ],
  });
  cards(doc, y, [
    {
      label: 'Deliver to',
      lines: d.customer ? customerLines(d.customer, d.contactName) : [n.issued_to ?? 'Site issue'],
    },
    {
      label: 'Delivery',
      rows: [
        ['Address', n.delivery_address],
        ['Project', n.project_name],
        ['Project ID', n.project_reference],
        ['Handed to', d.customer ? n.issued_to : null],
      ],
    },
  ]);
  const cols: Column[] = [
    { key: 'no', title: 'No.', w: 34 },
    { key: 'model', title: 'Model', w: 92 },
    { key: 'desc', title: 'Description', w: width - 34 - 92 - 62 - 130 },
    { key: 'qty', title: 'Qty', w: 62, align: 'right' },
    { key: 'track', title: 'Serial / lot', w: 130 },
  ];
  table(
    doc,
    cols,
    d.lines.map((l, i) => ({
      cells: {
        no: String(i + 1),
        model: l.model ?? '',
        desc: l.description,
        qty: `${qty(l.quantity)} ${l.uom}`,
        track: l.tracking ?? '',
      },
    })),
    r,
  );
  doc.y += 18;
  if (n.notes) block(doc, 'Notes', n.notes, r);
  // The customer signs, stamps and dates the copy we keep.
  signatures(
    doc,
    [
      { label: 'Delivered by (SHASHAT)', rows: ['Name', 'Signature', 'Date'] },
      {
        label: 'Received in good order by (customer)',
        rows: [
          `Name${n.received_by_name ? `: ${n.received_by_name}` : ''}`,
          'Signature and company stamp',
          `Date${n.received_on ? `: ${day(n.received_on)}` : ''}`,
        ],
      },
    ],
    r,
  );
  smallPrint(doc, 'Please note any shortage or visible damage on this note at delivery.', r);
  return finish(doc, done, { company: d.company });
}
