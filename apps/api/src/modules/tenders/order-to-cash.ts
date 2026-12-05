import { sql, type Kysely } from 'kysely';
import type { DB } from '../../database/schema';

/**
 * Order to cash for inquiries from the pre-ERP archive: for each inquiry, the
 * customer POs and invoices filed under its quote numbers (an invoice also
 * counts when it quotes one of those POs), and the payments received on them
 * (legacy_receipts). Totals: ordered (net), invoiced (net and incl. VAT),
 * received, outstanding (invoiced incl. VAT less received) and still to
 * invoice (ordered less invoiced, net).
 */

export interface O2cAccess {
  orders: boolean;
  invoices: boolean;
}

export interface O2cDoc {
  id: string;
  type: 'customer_po' | 'customer_invoice';
  number: string;
  date: string | null;
  quote: string | null;
  party: string | null;
  net: number | null;
  total: number | null;
  /** The amounts read from the document don't add up (a scan misread): not counted. */
  amount_unread: boolean;
  currency: string;
  cancelled: boolean;
  po_reference: string | null;
  source_path: string;
  /** Received on this invoice (receipts naming it; one covering several is split pro rata). */
  received?: number;
}

export interface O2cReceipt {
  id: string;
  invoice_numbers: string[];
  po_number: string | null;
  project_ref: string | null;
  amount: number;
  currency: string;
  received_on: string | null;
  as_of: string | null;
  source_path: string | null;
  note: string | null;
}

export type O2cStage =
  'quoted' | 'ordered' | 'partly_invoiced' | 'invoiced' | 'part_paid' | 'paid' | 'cancelled';

export interface O2c {
  quote_numbers: string[];
  orders: O2cDoc[];
  invoices: O2cDoc[];
  receipts: O2cReceipt[];
  ordered: number;
  invoiced_net: number;
  invoiced: number;
  received: number;
  outstanding: number;
  to_invoice: number;
  /** A payment record exists (a statement or a receipt entered in the ERP). */
  payment_recorded: boolean;
  /** The quote an order was placed on (the PO's quote number). */
  ordered_quotes: string[];
  stage: O2cStage;
}

const QT = /SHA-QT-\d\d-\d{3,4}/i;
/**
 * Amounts as read, unless they cannot be right: a negative net, or a net and
 * total that are not net + VAT (0 or 5%) within 2% — then neither is counted.
 */
function amounts(net: number | null, total: number | null) {
  const fits = (n: number, t: number) =>
    Math.abs(t - n * 1.05) <= 0.02 * t || Math.abs(t - n) <= 0.02 * t;
  const bad =
    (net !== null && net < 0) ||
    (total !== null && total < 0) ||
    (net !== null && total !== null && total > 0 && !fits(net, total));
  return bad
    ? { net: null, total: null, amount_unread: true }
    : { net, total, amount_unread: false };
}

const round = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));

/** Normalise an invoice number as printed ("SHA-INV-23-20" → "SHA-INV-23-020"). */
export function invoiceKey(n: string) {
  const m = /(SHA-(?:P-)?INV)-?(\d\d)-0*(\d{1,4})/i.exec(n.replace(/\s+/g, ''));
  return m ? `${m[1]!.toUpperCase()}-${m[2]}-${m[3]!.padStart(3, '0')}` : n.trim().toUpperCase();
}
/** A PO number compared loosely: "PO: PO25000048" = "PO25000048", "SC/2021/PRC/ PO-750" = "SC2021PRCPO750". */
export const poKey = (n: string) =>
  n
    .toUpperCase()
    .replace(/^\s*L?PO\s*(NUMBER)?\s*[:#]\s*/, '')
    .replace(/[^A-Z0-9]/g, '');
const PO_KEY_SQL = (x: ReturnType<typeof sql>) =>
  sql`regexp_replace(regexp_replace(upper(${x}), '^\\s*L?PO\\s*(NUMBER)?\\s*[:#]\\s*', ''), '[^A-Z0-9]', '', 'g')`;

export async function orderToCash(
  db: Kysely<DB>,
  companyId: string,
  inquiries: { id: string; numbers: string[] }[],
  access: O2cAccess,
): Promise<Map<string, O2c>> {
  const numbersOf = new Map(
    inquiries.map((i) => [
      i.id,
      [...new Set(i.numbers.filter((n) => QT.test(n)).map((n) => QT.exec(n)![0].toUpperCase()))],
    ]),
  );
  const all = [...new Set([...numbersOf.values()].flat())];
  const docs =
    all.length && (access.orders || access.invoices) ? await legacyDocs(db, companyId, all) : [];
  // Invoices that quote a PO of the inquiry but were filed without its quote number.
  const poNumbers = docs.filter((d) => d.type === 'customer_po').map((d) => d.number);
  const byPo = poNumbers.length
    ? (await legacyDocs(db, companyId, [], poNumbers)).filter(
        (d) => !docs.some((x) => x.id === d.id),
      )
    : [];
  const receipts =
    access.invoices && (docs.length || all.length)
      ? await db
          .selectFrom('legacy_receipts')
          .select([
            'id',
            'invoice_numbers',
            'po_number',
            'project_ref',
            'amount',
            'currency',
            sql<string | null>`to_char(received_on, 'YYYY-MM-DD')`.as('received_on'),
            sql<string | null>`to_char(as_of, 'YYYY-MM-DD')`.as('as_of'),
            'source_path',
            'note',
          ])
          .where('company_id', '=', companyId)
          .where('voided', '=', false)
          .execute()
      : [];
  const out = new Map<string, O2c>();
  for (const i of inquiries) {
    const numbers = numbersOf.get(i.id)!;
    const mine = docs.filter((d) => d.quote && numbers.includes(d.quote));
    const orders = mine.filter((d) => d.type === 'customer_po');
    const poKeys = new Set(orders.map((o) => poKey(o.number)));
    const invoices = [
      ...mine.filter((d) => d.type === 'customer_invoice'),
      ...byPo.filter((d) => d.po_reference && poKeys.has(poKey(d.po_reference))),
    ];
    const invKeys = new Map(invoices.map((d) => [invoiceKey(d.number), d]));
    // A payment names a PO: the inquiry's own POs, or a PO its invoices quote
    // (often the PO itself was never filed).
    const paidPoKeys = new Set([
      ...poKeys,
      ...invoices.filter((d) => d.po_reference).map((d) => poKey(d.po_reference!)),
    ]);
    paidPoKeys.delete('');
    const rs = receipts
      .filter((r) =>
        // A payment filed under a quotation belongs to that inquiry only.
        r.project_ref
          ? numbers.includes(r.project_ref.toUpperCase())
          : r.invoice_numbers.some((n) => invKeys.has(invoiceKey(n))) ||
            (!!r.po_number && paidPoKeys.has(poKey(r.po_number))),
      )
      .map((r) => ({ ...r, amount: Number(r.amount) }));
    // Each invoice's share of the receipts naming it.
    for (const inv of invoices) inv.received = 0;
    for (const r of rs) {
      const named = r.invoice_numbers
        .map((n) => invKeys.get(invoiceKey(n)))
        .filter((d): d is O2cDoc => !!d && !d.cancelled);
      const base = named.reduce((s, d) => s + (d.total ?? 0), 0);
      for (const d of named)
        d.received = round(
          (d.received ?? 0) + (base ? (r.amount * (d.total ?? 0)) / base : r.amount / named.length),
        );
    }
    const live = <T extends O2cDoc>(ds: T[]) => ds.filter((d) => !d.cancelled);
    const ordered = round(live(orders).reduce((s, d) => s + (d.net ?? (d.total ?? 0) / 1.05), 0));
    const invoicedNet = round(
      live(invoices).reduce((s, d) => s + (d.net ?? (d.total ?? 0) / 1.05), 0),
    );
    const invoiced = round(live(invoices).reduce((s, d) => s + (d.total ?? d.net ?? 0), 0));
    const received = round(rs.reduce((s, r) => s + r.amount, 0));
    const toInvoice = round(Math.max(0, ordered - invoicedNet));
    const outstanding = round(invoiced - received);
    const anyLive = live(orders).length + live(invoices).length > 0;
    const stage: O2cStage =
      !anyLive && orders.length + invoices.length > 0
        ? 'cancelled'
        : !invoiced
          ? ordered
            ? 'ordered'
            : 'quoted'
          : received >= invoiced - 1
            ? toInvoice > 1
              ? 'partly_invoiced'
              : 'paid'
            : received > 0
              ? 'part_paid'
              : toInvoice > 1
                ? 'partly_invoiced'
                : 'invoiced';
    out.set(i.id, {
      quote_numbers: numbers,
      orders: access.orders ? orders : [],
      invoices: access.invoices ? invoices : [],
      receipts: access.invoices ? rs : [],
      ordered: access.orders ? ordered : 0,
      invoiced_net: access.invoices ? invoicedNet : 0,
      invoiced: access.invoices ? invoiced : 0,
      received: access.invoices ? received : 0,
      outstanding: access.invoices ? outstanding : 0,
      to_invoice: access.orders && access.invoices ? toInvoice : 0,
      payment_recorded: rs.length > 0,
      ordered_quotes: [...new Set(orders.map((o) => o.quote).filter((q): q is string => !!q))],
      stage,
    });
  }
  return out;
}

/**
 * The quote a PO or invoice belongs to: the quotation read from it, else its
 * project ref, which on pre-ERP documents is often the printed project ID
 * ("SHA-23-414-SCG" for SHA-QT-23-414).
 */
const QUOTE_OF = sql<string | null>`regexp_replace(
  substring(upper(COALESCE(NULLIF(l.data->>'quotation', ''), l.project_ref, ''))
            from 'SHA-(?:QT-)?[0-9]{2}-[0-9]{3,4}'),
  '^SHA-(QT-)?', 'SHA-QT-')`;

async function legacyDocs(
  db: Kysely<DB>,
  companyId: string,
  quotes: string[],
  poRefs: string[] = [],
): Promise<O2cDoc[]> {
  if (!quotes.length && !poRefs.length) return [];
  const rows = await db
    .selectFrom('legacy_documents as l')
    .leftJoin('customers as c', 'c.id', 'l.customer_id')
    .select([
      'l.id',
      'l.document_type',
      'l.number',
      sql<string | null>`to_char(l.document_date, 'YYYY-MM-DD')`.as('date'),
      QUOTE_OF.as('quote'),
      sql<string | null>`COALESCE(c.name, l.party_name, l.data->>'customer')`.as('party'),
      'l.net_amount',
      'l.total_amount',
      sql<string | null>`l.data->>'net'`.as('data_net'),
      'l.currency',
      sql<boolean>`COALESCE(l.data->>'cancelled', '') = 'true'`.as('cancelled'),
      sql<string | null>`l.data->>'po_reference'`.as('po_reference'),
      'l.source_path',
    ])
    .where('l.company_id', '=', companyId)
    .where('l.document_type', 'in', ['customer_po', 'customer_invoice'])
    .where(sql<boolean>`COALESCE(l.data->>'voided', '') <> 'true'`)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('legacy_documents as n')
            .select('n.id')
            .whereRef('n.company_id', '=', 'l.company_id')
            .whereRef('n.document_type', '=', 'l.document_type')
            .whereRef('n.number', '=', 'l.number')
            .whereRef('n.revision', '>', 'l.revision'),
        ),
      ),
    )
    .where((eb) =>
      eb.or([
        ...(quotes.length ? [eb(QUOTE_OF, 'in', quotes)] : []),
        ...(poRefs.length
          ? [eb(PO_KEY_SQL(sql`l.data->>'po_reference'`), 'in', poRefs.map(poKey))]
          : []),
      ]),
    )
    .orderBy('l.document_date')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    type: r.document_type as 'customer_po' | 'customer_invoice',
    number: r.number,
    date: r.date,
    quote: r.quote,
    party: r.party,
    ...amounts(num(r.net_amount) ?? num(r.data_net), num(r.total_amount)),
    currency: r.currency,
    cancelled: r.cancelled,
    po_reference: r.po_reference,
    source_path: r.source_path,
  }));
}
