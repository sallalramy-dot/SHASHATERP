import {
  M,
  addressText,
  block,
  cards,
  createDoc,
  day,
  finish,
  money,
  qty,
  smallPrint,
  type Column,
  type Running,
  table,
  titleBand,
  totals,
  unitPrice,
} from '../../common/doc-kit';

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

export const poRef = (po: { number: string; revision: number }) =>
  po.revision > 0 ? `${po.number} Rev ${po.revision}` : po.number;

/** Purchase order sent to the supplier. Never shows internal notes or AED conversion. */
export function renderPoPdf(d: PoPdfData): Promise<Buffer> {
  const ref = poRef(d.po);
  const { doc, done } = createDoc(`Purchase order ${ref}`, d.company.legal_name);
  const r: Running = { ref: `Purchase order ${ref}` };
  const width = doc.page.width - 2 * M;
  const po = d.po;
  const y = titleBand(doc, {
    title: 'Purchase order',
    number: ref,
    facts: [
      ['Date', day(po.order_date)],
      ...(po.expected_delivery
        ? [['Delivery date', day(po.expected_delivery)] as [string, string]]
        : []),
      ['Currency', po.currency],
    ],
  });
  const s = d.supplier;
  cards(doc, y, [
    {
      label: 'Supplier',
      lines: [
        `${s.name} (${s.code})`,
        ...(addressText(s.address) ? [addressText(s.address)] : []),
        ...(s.vat_trn ? [`TRN ${s.vat_trn}`] : []),
        ...(s.contact_name || s.contact_email
          ? [`Attn: ${[s.contact_name, s.contact_email].filter(Boolean).join(' · ')}`]
          : []),
      ],
    },
    {
      label: 'Order',
      rows: [
        ['Deliver to', po.delivery_address],
        ['Incoterms', po.incoterms],
        ['Payment', po.payment_terms],
        ['Your reference', po.supplier_reference],
        ['Project', po.project_reference],
        ['Buyer', [po.buyer_name, po.buyer_email].filter(Boolean).join(' · ') || null],
      ],
    },
  ]);
  const cols: Column[] = [
    { key: 'no', title: 'No.', w: 30 },
    { key: 'model', title: 'Item', w: 100 },
    { key: 'desc', title: 'Description', w: width - 30 - 100 - 58 - 80 - 90 },
    { key: 'qty', title: 'Qty', w: 58, align: 'right' },
    { key: 'unit', title: 'Unit price', w: 80, align: 'right' },
    { key: 'price', title: `Amount (${po.currency})`, w: 90, align: 'right' },
  ];
  table(
    doc,
    cols,
    d.lines.map((l) => ({
      cells: {
        no: String(l.line_no),
        model: [l.supplier_sku, l.sku && l.sku !== l.supplier_sku ? `(${l.sku})` : null]
          .filter(Boolean)
          .join(' '),
        desc: l.expected_delivery
          ? `${l.description}\nDelivery: ${day(l.expected_delivery)}`
          : l.description,
        qty: `${qty(l.quantity)} ${l.uom}`,
        unit: unitPrice(l.unit_price),
        price: money(l.line_total),
      },
    })),
    r,
  );
  totals(
    doc,
    [
      ['Subtotal', money(po.subtotal)],
      [`VAT ${Number(po.vat_rate)}%`, money(po.vat_amount)],
    ],
    [`Total (${po.currency})`, money(po.total)],
    r,
  );
  doc.y += 4;
  if (po.notes) block(doc, 'Notes', po.notes, r);
  smallPrint(
    doc,
    'Please quote our PO number on your delivery note and invoice. Goods are received subject to inspection; ' +
      'quantities above the ordered quantity are not accepted.',
    r,
  );
  return finish(doc, done, { company: d.company, watermark: d.watermark });
}
