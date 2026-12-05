import {
  C,
  HAS_ARABIC,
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
    retention_amount?: string | null;
    retention_released_at?: Date | string | null;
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

/**
 * UAE tax invoice / tax credit note: the words "Tax Invoice" (with the
 * Arabic title), the supplier's TRN in the title band and footer, the
 * customer's TRN when registered, the sequential number, date, VAT rate and
 * amount per line and the VAT total in AED. Never shows costs.
 */
export function renderInvoicePdf(d: InvoicePdfData): Promise<Buffer> {
  const credit = d.invoice.kind === 'credit_note';
  const title = credit ? 'Tax Credit Note' : 'Tax Invoice';
  const ref = d.invoice.number ?? 'DRAFT';
  const inv = d.invoice;
  const cur = inv.currency;
  const { doc, done } = createDoc(`${title.toUpperCase()} ${ref}`, d.company.legal_name);
  const r: Running = { ref: `${title} ${ref}` };
  const width = doc.page.width - 2 * M;

  const y = titleBand(doc, {
    title,
    titleAr: HAS_ARABIC ? (credit ? 'إشعار دائن ضريبي' : 'فاتورة ضريبية') : undefined,
    number: ref,
    facts: [
      ['Date', day(inv.invoice_date)],
      ...(inv.due_date ? [['Due date', day(inv.due_date)] as [string, string]] : []),
      ...(d.company.vat_trn ? [['Supplier TRN', d.company.vat_trn] as [string, string]] : []),
    ],
  });
  cards(doc, y, [
    {
      label: 'Supplier',
      lines: [
        d.company.legal_name,
        ...(addressText(d.company.address) ? [addressText(d.company.address)] : []),
        ...(d.company.vat_trn ? [`TRN ${d.company.vat_trn}`] : []),
      ],
    },
    {
      label: 'Bill to',
      lines: [
        `${d.customer.name} (${d.customer.code})`,
        ...(addressText(d.customer.billing_address)
          ? [addressText(d.customer.billing_address)]
          : []),
        ...(d.customer.vat_trn ? [`Customer TRN ${d.customer.vat_trn}`] : []),
      ],
    },
    {
      label: credit ? 'Credit note' : 'Invoice',
      rows: [
        ['Payment terms', inv.payment_terms],
        ['Your reference', inv.customer_reference],
        ['Project', inv.project_code],
        ['Sales order', inv.sales_order_number],
        ['Against invoice', inv.original_invoice_number],
        ['Reason', inv.reason],
        ['Currency', cur],
      ],
    },
  ]);

  const cols: Column[] = [
    { key: 'no', title: 'No.', w: 28 },
    { key: 'desc', title: 'Description', w: width - 28 - 54 - 70 - 78 - 40 - 66 },
    { key: 'qty', title: 'Qty', w: 54, align: 'right' },
    { key: 'unit', title: 'Unit price', w: 70, align: 'right' },
    { key: 'net', title: `Net (${cur})`, w: 78, align: 'right' },
    { key: 'rate', title: 'VAT %', w: 40, align: 'right' },
    { key: 'vat', title: `VAT (${cur})`, w: 66, align: 'right' },
  ];
  table(
    doc,
    cols,
    d.lines.map((l) => ({
      cells: {
        no: String(l.line_no),
        desc: l.description,
        qty: `${qty(l.quantity)} ${l.uom}`,
        unit: unitPrice(l.unit_price),
        net: money(l.line_total),
        rate: `${Number(l.vat_rate)}%`,
        vat: money(l.vat_amount),
      },
    })),
    r,
  );
  const after: [string, string][] = [];
  if (cur !== 'AED') {
    const vatAed = (Number(inv.vat_amount) * Number(inv.fx_rate)).toFixed(2);
    after.push([`VAT in AED (rate ${Number(inv.fx_rate)})`, money(vatAed)]);
    after.push(['Total in AED', money(inv.total_base)]);
  }
  // Retention held by the customer is shown so the amount due now is clear.
  if (Number(inv.retention_amount ?? 0) > 0 && !inv.retention_released_at) {
    after.push([`Retention held until the end of the DLP (${cur})`, money(inv.retention_amount!)]);
    after.push([
      `Due now (${cur})`,
      money((Number(inv.total) - Number(inv.retention_amount)).toFixed(2)),
    ]);
  }
  totals(
    doc,
    [
      ['Total excluding VAT', money(inv.subtotal)],
      ['VAT', money(inv.vat_amount)],
    ],
    [`Total including VAT (${cur})`, money(inv.total)],
    r,
    after,
  );
  doc.y += 4;
  if (inv.notes) block(doc, 'Notes', inv.notes, r);
  if (d.bankDetails && !credit) block(doc, 'Bank details', d.bankDetails, r);
  if (d.footer) smallPrint(doc, d.footer, r);
  doc.fillColor(C.ink);
  return finish(doc, done, { company: d.company, watermark: d.watermark });
}
