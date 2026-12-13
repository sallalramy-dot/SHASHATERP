import { useEffect, useRef, useState } from 'react';
import { ORDER_REVIEW_ITEMS, type OrderReviewKey } from '@shashat/shared';
import { RecordTimeline } from './Timeline';
import { EmailButton } from './EmailDocument';
import { api, currentUserId } from './api';
import { DataTable, type Column } from './DataTable';
import { parsePasted } from './excel';
import { ask, confirmAction, toast } from './feedback';
import { t } from './i18n';
import { Icon } from './icons';
import { useSheetKeys } from './sheet';
import { ProposalButton, RecordFiles } from './Presales';
import { RecordWorkbooks } from './Workbook';
import { SheetLinks, SheetPanel, useQuoteSheet } from './QuoteWorkbook';
import type { Customer } from './Customers';
import type { Product } from './Products';
import {
  ApprovalCard,
  Card,
  date,
  ErrorText,
  Field,
  go,
  Link,
  money,
  openPdf,
  pct,
  plain,
  Status,
  useAction,
  useApi,
} from './ui';
import {
  LEGACY_PREFIX,
  legacyStatus,
  openRow,
  partyOf,
  projectOf,
  useLegacyRows,
  withLegacy,
} from './Legacy';

// ---------------------------------------------------------------------------
// Types (as returned by the API; cost fields are absent without permission)
// ---------------------------------------------------------------------------

/**
 * The catalogue item a pasted model names: its SKU, manufacturer part number
 * (alone or after the brand) or SHASHAT part number, ignoring case, spaces
 * and punctuation, when exactly one active item matches.
 */
function findProduct(products: Product[] | null | undefined, model: string | null | undefined) {
  const key = (v: string | null | undefined) => (v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const k = key(model);
  if (!k || !products) return undefined;
  const hits = products.filter(
    (p) =>
      p.status === 'active' &&
      [p.sku, p.mpn, p.brand && p.mpn ? p.brand + p.mpn : null, p.part_number].some(
        (v) => v && key(v) === k,
      ),
  );
  return hits.length === 1 ? hits[0] : undefined;
}

interface Line {
  id: string;
  product_id: string | null;
  /** The catalogue SKU, item code and SHASHAT part number of the linked product. */
  product_sku?: string | null;
  product_item_code?: string | null;
  product_part_number?: string | null;
  model: string | null;
  description: string;
  client_reference: string | null;
  quantity: string;
  uom: string;
  print_mode: 'show' | 'hidden';
  unit_price_override: string | null;
  unit_price: string;
  line_total: string;
  cost_method?: 'manual' | 'percent_of_cogs';
  cost_percent?: string | null;
  unit_cost?: string;
  cost_currency?: string;
  supplier_discount_pct?: string;
  shipping_pct?: string;
  margin_pct?: string;
  unit_cost_ex_works?: string;
  unit_cost_delivered?: string;
  line_cost?: string;
  /** The line's place in its costing tab of the workbook. */
  source_ref?: number | null;
}
interface Section {
  id: string;
  title: string;
  description: string | null;
  price_display: 'lump_sum' | 'itemized';
  total: string;
  lines: Line[];
}
interface Option {
  id: string;
  name: string;
  description: string | null;
  price_basis: 'delivered' | 'ex_works';
  discount_pct: string;
  discount_label: string | null;
  /** Marked "Recommended" on the printed summary page. */
  recommended?: boolean;
  /** Key figures printed on the summary page, one "Label: value" per line. */
  highlights?: string | null;
  subtotal: string;
  discount_amount: string;
  net_total: string;
  vat_amount: string;
  grand_total: string;
  cost_ex_works?: string;
  cost_delivered?: string;
  price_ex_works?: string;
  margin_pct?: string | null;
  /** The workbook tab the option was read from. */
  source_tab?: string | null;
  sections: Section[];
}
interface Quotation {
  id: string;
  number: string;
  revision: number;
  status: string;
  customer_id: string;
  contact_id: string | null;
  opportunity_id: string | null;
  project_name: string;
  project_reference: string | null;
  customer_reference: string | null;
  quote_date: string;
  valid_until: string;
  validity_days: number;
  currency: string;
  vat_rate: string;
  fx_rates?: Record<string, string>;
  incoterms: string | null;
  payment_terms: string | null;
  delivery_terms: string | null;
  warranty_terms: string | null;
  includes_installation: boolean;
  notes: string | null;
  /** Proposal summary printed on the summary page. */
  summary?: string | null;
  internal_notes: string | null;
  contact_email: string | null;
  approval_amount: string | null;
  sent_at: string | null;
  sent_document_id: string | null;
  declined_reason: string | null;
  /** The costing workbook behind the quote (OneDrive path), if any. */
  workbook_path?: string | null;
  customer: { id: string; code: string; name: string };
  contact: { id: string; name: string } | null;
  salesperson: { id: string; display_name: string } | null;
  options: Option[];
  revisions: { id: string; revision: number; status: string }[];
  sales_order: { id: string; number: string; status: string } | null;
  deal: { id: string; deal_no: string; title: string; status: string } | null;
  approval: {
    id: string;
    status: string;
    steps: {
      name: string;
      status: string;
      acted_by_name: string | null;
      acted_at: string | null;
      comment: string | null;
      approver_role_name: string | null;
      approver_user_name: string | null;
    }[];
  } | null;
  warnings: string[];
  /** Expired, suspended or soon-expiring product certificates on the lines (QUO-3). */
  certificate_warnings?: {
    product_id: string;
    certificate_code: string;
    kind: 'expired' | 'suspended' | 'expires_before_validity';
    blocking: boolean;
    message: string;
  }[];
  /** Lines taken from a workbook tab that differs from the quote: what to check. */
  lines_review?: string | null;
  lines_checked_at?: string | null;
  can_see_costs: boolean;
}
interface Settings {
  default_margin_pct?: string;
  default_shipping_pct?: string;
  default_cost_currency?: string;
  warranty_cost_pct_per_year?: string;
  warranty_margin_pct?: string;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

interface QuoteRow {
  id: string;
  number: string;
  revision: number;
  status: string;
  customer_name: string;
  project_name: string;
  quote_date: string;
  max_grand_total: string | null;
  min_margin_pct?: string | null;
  salesperson_name: string | null;
  option_count: string;
  lines_review?: string | null;
  lines_checked_at?: string | null;
}

export function QuotationList({ canCreate }: { canCreate: boolean }) {
  const live = useApi<QuoteRow[]>('/quotations');
  const legacy = useLegacyRows<QuoteRow>('quotation', (d) => ({
    id: LEGACY_PREFIX + d.id,
    number: d.number,
    revision: 0,
    status: legacyStatus(d),
    customer_name: partyOf(d),
    project_name: projectOf(d),
    quote_date: d.document_date ?? '',
    max_grand_total: d.total_amount,
    salesperson_name: null,
    option_count: '1',
  }));
  const data = withLegacy(live.data, legacy);
  const error = live.error;
  const [creating, setCreating] = useState(false);
  const showMargin = data?.some((q) => 'min_margin_pct' in q);
  const columns: Column<QuoteRow>[] = [
    {
      key: 'number',
      label: t('Number'),
      value: (q) => q.number,
      render: (q) => (
        <>
          <strong>{q.number}</strong>
          {q.revision > 0 && <span className="muted"> Rev {q.revision}</span>}
        </>
      ),
    },
    {
      key: 'customer',
      label: t('Customer / project'),
      value: (q) => `${q.customer_name} ${q.project_name ?? ''}`,
      render: (q) => (
        <>
          {q.customer_name}
          <div className="muted">
            {q.project_name}
            {Number(q.option_count) > 1 && ` · ${q.option_count} options`}
          </div>
        </>
      ),
    },
    {
      key: 'customer_name',
      label: t('Customer'),
      value: (q) => q.customer_name,
      facet: true,
      hidden: true,
    },
    {
      key: 'date',
      label: t('Date'),
      value: (q) => q.quote_date,
      kind: 'date',
      render: (q) => date(q.quote_date),
    },
    {
      key: 'check',
      label: t('Lines'),
      value: (q) => (q.lines_review && !q.lines_checked_at ? 'To check' : ''),
      facet: true,
      hidden: true,
    },
    {
      key: 'salesperson',
      label: t('Salesperson'),
      value: (q) => q.salesperson_name ?? '',
      facet: true,
      hidden: true,
    },
    {
      key: 'status',
      label: t('Status'),
      value: (q) => q.status,
      kind: 'status',
      facet: true,
      render: (q) => <Status value={q.status} />,
    },
    {
      key: 'total',
      label: t('Total incl. VAT'),
      value: (q) => q.max_grand_total,
      kind: 'money',
      total: true,
      render: (q) => (
        <>
          {Number(q.option_count) > 1 && <span className="muted">up to </span>}
          {money(q.max_grand_total)}
        </>
      ),
    },
    ...(showMargin
      ? [
          {
            key: 'margin',
            label: t('Margin'),
            value: (q: QuoteRow) => (q.min_margin_pct == null ? null : Number(q.min_margin_pct)),
            kind: 'number' as const,
            render: (q: QuoteRow) => pct(q.min_margin_pct),
          },
        ]
      : []),
  ];
  return (
    <>
      <DataTable
        listKey="quotations"
        title={t('Quotations')}
        rows={data}
        error={error}
        columns={columns}
        rowKey={(q) => q.id}
        onOpen={(q) => openRow(q, (id) => `/quotations/${id}`)}
        userId={currentUserId() ?? undefined}
        presets={[
          { name: 'Drafts', state: { filters: { status: ['draft'] } } },
          { name: 'Awaiting approval', state: { filters: { status: ['pending_approval'] } } },
          { name: 'Sent to customer', state: { filters: { status: ['approved', 'sent'] } } },
          { name: 'Won', state: { filters: { status: ['accepted'] } } },
          { name: 'Before the ERP', state: { filters: { status: ['legacy'] } } },
          { name: 'Lines to check', state: { filters: { check: ['To check'] } } },
        ]}
        empty={t('No quotations.')}
        actions={
          canCreate && (
            <button className="primary" onClick={() => setCreating(true)}>
              <Icon name="plus" size={16} /> {t('New quotation')}
            </button>
          )
        }
        intro={creating && <NewQuotation onCancel={() => setCreating(false)} />}
      />
    </>
  );
}

function NewQuotation({ onCancel }: { onCancel: () => void }) {
  const customers = useApi<Customer[]>('/customers?status=active');
  const [customerId, setCustomerId] = useState('');
  const [projectName, setProjectName] = useState('');
  const [tenderId, setTenderId] = useState('');
  const deals = useApi<{ id: string; deal_no: string; title: string }[]>('/tenders?status=open');
  const action = useAction();
  return (
    <Card title="New quotation">
      <div className="form inline">
        <select
          value={tenderId}
          onChange={(e) => {
            setTenderId(e.target.value);
            const d = deals.data?.find((x) => x.id === e.target.value);
            if (d && !projectName.trim()) setProjectName(d.title);
          }}
          aria-label="Deal"
        >
          <option value="">New deal</option>
          {deals.data?.map((d) => (
            <option key={d.id} value={d.id}>
              {d.deal_no} · {d.title}
            </option>
          ))}
        </select>
        <select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
          <option value="">Customer…</option>
          {customers.data?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <input
          className="grow"
          placeholder="Project name"
          value={projectName}
          onChange={(e) => setProjectName(e.target.value)}
        />
        <button
          className="primary"
          disabled={!customerId || !projectName.trim() || action.busy}
          onClick={() =>
            action.run(async () => {
              const q = await api<{ id: string }>('/quotations', {
                method: 'POST',
                body: JSON.stringify({ customerId, projectName, tenderId: tenderId || null }),
              });
              go(`/quotations/${q.id}`);
            })
          }
        >
          Create
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
      <ErrorText error={action.error} />
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

type Header = {
  contactId: string;
  projectName: string;
  projectReference: string;
  customerReference: string;
  quoteDate: string;
  validityDays: string;
  incoterms: string;
  paymentTerms: string;
  deliveryTerms: string;
  warrantyTerms: string;
  scope: string;
  notes: string;
  summary: string;
  internalNotes: string;
  contactEmail: string;
  fx: string;
};

function headerOf(q: Quotation): Header {
  return {
    contactId: q.contact_id ?? '',
    projectName: q.project_name,
    projectReference: q.project_reference ?? '',
    customerReference: q.customer_reference ?? '',
    quoteDate: q.quote_date,
    validityDays: String(q.validity_days),
    incoterms: q.incoterms ?? '',
    paymentTerms: q.payment_terms ?? '',
    deliveryTerms: q.delivery_terms ?? '',
    warrantyTerms: q.warranty_terms ?? '',
    scope: q.includes_installation === false ? 'supply' : 'install',
    notes: q.notes ?? '',
    summary: q.summary ?? '',
    internalNotes: q.internal_notes ?? '',
    contactEmail: q.contact_email ?? '',
    fx: Object.entries(q.fx_rates ?? {})
      .map(([k, v]) => `${k} ${plain(v)}`)
      .join(', '),
  };
}

/** A number typed by the user, as the API expects it ("1,250.50" → "1250.50"). */
const n = (v: string | null | undefined) =>
  String(v ?? '')
    .replace(/,/g, '')
    .trim() || '0';
const nul = (v: string) => (v.trim() ? v.trim() : null);

function parseFx(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(',')) {
    const m = part.trim().match(/^([A-Za-z]{3})\s*[:=]?\s*([\d.]+)$/);
    if (m) out[m[1].toUpperCase()] = m[2];
    else if (part.trim())
      throw new Error(`Exchange rate "${part.trim()}" should look like "USD 3.685"`);
  }
  return out;
}

function optionsBody(options: Option[], canCost: boolean) {
  return options.map((o) => ({
    id: o.id,
    name: o.name,
    description: o.description || null,
    priceBasis: o.price_basis,
    discountPct: o.discount_pct.trim() || '0',
    discountLabel: o.discount_label || null,
    recommended: !!o.recommended,
    highlights: o.highlights?.trim() || null,
    sections: o.sections.map((s) => ({
      title: s.title,
      description: s.description || null,
      priceDisplay: s.price_display,
      lines: s.lines.map((l) => ({
        ...(l.id && !l.id.startsWith('new-') && { id: l.id }),
        productId: l.product_id,
        model: l.model || null,
        description: l.description,
        clientReference: l.client_reference || null,
        quantity: n(l.quantity),
        uom: l.uom || 'EA',
        printMode: l.print_mode,
        unitPriceOverride: l.unit_price_override?.trim() ? n(l.unit_price_override) : null,
        ...(canCost && {
          costMethod: l.cost_method ?? 'manual',
          costPercent: l.cost_method === 'percent_of_cogs' ? n(l.cost_percent) : null,
          unitCost: n(l.unit_cost),
          costCurrency: (l.cost_currency || 'USD').toUpperCase(),
          supplierDiscountPct: n(l.supplier_discount_pct),
          shippingPct: n(l.shipping_pct),
          marginPct: n(l.margin_pct),
        }),
      })),
    })),
  }));
}

const LINE_NUMBERS = [
  'quantity',
  'unit_price_override',
  'cost_percent',
  'unit_cost',
  'supplier_discount_pct',
  'shipping_pct',
  'margin_pct',
] as const;

/** Editable copy of the options, with numbers in plain form ("20.0000" → "20"). */
function editableCopy(options: Option[]): Option[] {
  return options.map((o) => ({
    ...o,
    discount_pct: plain(o.discount_pct),
    sections: o.sections.map((s) => ({
      ...s,
      lines: s.lines.map((l) => {
        const out: Line = { ...l };
        for (const k of LINE_NUMBERS)
          if (out[k] !== null && out[k] !== undefined) out[k] = plain(out[k]);
        return out;
      }),
    })),
  }));
}

let tmp = 0;
const newId = () => `new-${++tmp}`;

export function QuotationPage({
  id,
  canManage,
  canConvert,
}: {
  id: string;
  canManage: boolean;
  canConvert: boolean;
}) {
  const { data: q, error, setData, reload } = useApi<Quotation>(`/quotations/${id}`);
  const settings = useApi<Settings>('/sales/settings');
  const customer = useApi<{ contacts: { id: string; name: string }[] }>(
    q ? `/customers/${q.customer_id}` : null,
  );
  const products = useApi<Product[]>(canManage ? '/products?status=active' : null);
  const [header, setHeader] = useState<Header | null>(null);
  const [options, setOptions] = useState<Option[] | null>(null);
  const [tab, setTab] = useState(0);
  const [converting, setConverting] = useState(false);
  const action = useAction();
  const sheet = useQuoteSheet(id, q?.number ?? '');
  // Spreadsheet keys on the line tables: Enter/arrows, Ctrl+D, and pasting
  // blocks from Excel (rows past the end become new lines).
  const linesRef = useRef<HTMLDivElement>(null);
  const extraRows = useRef<(rows: string[][], col: number, cell: Element) => void>(undefined);
  useSheetKeys(linesRef, { onExtraRows: (r, c, el) => extraRows.current?.(r, c, el) });

  useEffect(() => {
    if (q) {
      setHeader(headerOf(q));
      setOptions(editableCopy(q.options));
      setTab((t) => Math.min(t, q.options.length - 1));
    }
  }, [q]);

  if (!q || !header || !options) return <ErrorText error={error} />;
  const canCost = q.can_see_costs;
  const canEdit = canManage && (q.status === 'draft' || q.status === 'approved');
  // A quote the customer has: its lines' wording and model can be corrected, not its prices.
  const canDetail =
    canManage && !canEdit && ['sent', 'accepted', 'declined', 'rejected'].includes(q.status);
  const saved = new Map(
    q.options.flatMap((o) => o.sections.flatMap((s) => s.lines.map((l) => [l.id, l] as const))),
  );
  const detailEdits = options.flatMap((o) =>
    o.sections.flatMap((s) =>
      s.lines.filter((l) => {
        const was = saved.get(l.id);
        return was && ((was.model ?? '') !== (l.model ?? '') || was.description !== l.description);
      }),
    ),
  );
  const toCheck = !!q.lines_review && !q.lines_checked_at;
  const dirty =
    JSON.stringify(header) !== JSON.stringify(headerOf(q)) ||
    JSON.stringify(options) !== JSON.stringify(editableCopy(q.options));
  const option = options[tab] ?? options[0];

  // Updates read the latest state, so several cells changed at once (a paste
  // from Excel) all apply.
  const at = Math.min(tab, options.length - 1);
  const setOption = (patch: Partial<Option> | ((o: Option) => Partial<Option>)) =>
    setOptions((prev) =>
      (prev ?? []).map((o, i) =>
        i === at ? { ...o, ...(typeof patch === 'function' ? patch(o) : patch) } : o,
      ),
    );
  const setSection = (si: number, patch: Partial<Section> | ((s: Section) => Partial<Section>)) =>
    setOption((o) => ({
      sections: o.sections.map((s, i) =>
        i === si ? { ...s, ...(typeof patch === 'function' ? patch(s) : patch) } : s,
      ),
    }));
  const setLine = (si: number, li: number, patch: Partial<Line>) =>
    setSection(si, (s) => ({
      lines: s.lines.map((l, i) => (i === li ? { ...l, ...patch } : l)),
    }));
  const addLine = (si: number, line: Partial<Line>) => addLines(si, [line]);
  const addLines = (si: number, added: Partial<Line>[]) =>
    setSection(si, (s) => ({
      lines: [
        ...s.lines,
        ...added.map(
          (line) =>
            ({
              id: newId(),
              product_id: null,
              model: '',
              description: '',
              client_reference: null,
              quantity: '1',
              uom: 'EA',
              print_mode: 'show',
              unit_price_override: null,
              unit_price: '0',
              line_total: '0',
              ...(canCost && {
                cost_method: 'manual' as const,
                unit_cost: '0',
                cost_currency: settings.data?.default_cost_currency ?? 'USD',
                supplier_discount_pct: '0',
                shipping_pct: settings.data?.default_shipping_pct ?? '20',
                margin_pct: settings.data?.default_margin_pct ?? '50',
              }),
              ...line,
            }) as Line,
        ),
      ],
    }));
  // The editable field in each column of the lines table (null = read-only).
  const lineFields: (keyof Line | null)[] = [
    'model',
    'description',
    'quantity',
    'print_mode',
    ...(canCost
      ? ([
          'unit_cost',
          'cost_currency',
          'supplier_discount_pct',
          'shipping_pct',
          'margin_pct',
          null,
        ] as const)
      : []),
    'unit_price_override',
    null,
    null,
  ];
  extraRows.current = (rows, startCol, cell) => {
    const si = Number(cell.closest('[data-section]')?.getAttribute('data-section'));
    if (!canEdit || !Number.isInteger(si)) return;
    const n = (v: string) => v.replace(/[, ]/g, '');
    const lines = rows.map((values) => {
      const line: Record<string, string | null> = {};
      let c = startCol;
      for (const v of values) {
        while (c < lineFields.length && !lineFields[c]) c++;
        const f = lineFields[c++];
        if (!f || v === '') continue;
        if (f === 'print_mode') line[f] = /^h/i.test(v) ? 'hidden' : 'show';
        else if (f === 'cost_currency') line[f] = v.toUpperCase();
        else if (f === 'model' || f === 'description') line[f] = v;
        else if (Number.isFinite(Number(n(v)))) line[f] = n(v);
      }
      const p = findProduct(products.data, line.model);
      return {
        ...line,
        product_id: p?.id ?? null,
        description: line.description || p?.description || p?.name || line.model || '',
        uom: p?.uom || 'EA',
      } as Partial<Line>;
    });
    addLines(si, lines);
    toast(t('{n} lines added from the paste. Check them, then save.', { n: lines.length }));
  };
  /**
   * Paste rows copied from Excel: Model, Description, Qty, UoM and, for
   * people who see costs, Unit cost and Currency. A model that matches a
   * product SKU links the line to that product.
   */
  const pasteLines = async (si: number) => {
    const cols = canCost
      ? 'Model · Description · Qty · UoM · Unit cost · Currency'
      : 'Model · Description · Qty · UoM';
    const text = await ask(t('Paste lines from Excel'), {
      label: t('Copy the rows in Excel (without the header) and paste them here'),
      multiline: true,
      required: true,
      confirm: t('Add lines'),
      body: t('Columns in this order: {cols}', { cols }),
    });
    if (!text) return;
    const rows = parsePasted(text);
    const lines = rows.map((r) => {
      const [model = '', description = '', qty = '1', uom = '', cost = '', currency = ''] = r;
      const p = findProduct(products.data, model);
      const n = (v: string) => v.replace(/[, ]/g, '');
      return {
        product_id: p?.id ?? null,
        model: model || null,
        description: description || p?.description || p?.name || model,
        quantity: Number.isFinite(Number(n(qty))) && n(qty) ? n(qty) : '1',
        uom: uom || p?.uom || 'EA',
        ...(canCost && cost && Number.isFinite(Number(n(cost))) && { unit_cost: n(cost) }),
        ...(canCost &&
          currency &&
          /^[A-Za-z]{3}$/.test(currency) && { cost_currency: currency.toUpperCase() }),
      } as Partial<Line>;
    });
    addLines(si, lines);
    toast(t('{n} lines added. Check them, then save.', { n: lines.length }));
  };
  const addProduct = async (si: number, productId: string) => {
    const p = products.data?.find((x) => x.id === productId);
    if (!p) return;
    let cost: Partial<Line> = {};
    if (canCost) {
      // Own products: the released BoM or Manufacturing's standard cost, in
      // the company currency. Otherwise the purchase price with its discount.
      if (p.is_manufactured || p.kind === 'assembly') {
        const rolled = await api<{ unitCost: string | null; source: string; currency: string }>(
          `/products/${p.id}/cost`,
        ).catch(() => null);
        if ((rolled?.source === 'bom' || rolled?.source === 'standard_cost') && rolled.unitCost)
          cost = {
            unit_cost: rolled.unitCost,
            cost_currency: rolled.currency,
            supplier_discount_pct: '0',
          };
      }
      if (!cost.unit_cost)
        cost = {
          unit_cost: p.purchase_price ?? '0',
          cost_currency: p.cost_currency,
          supplier_discount_pct: p.supplier_discount_pct,
        };
    }
    addLine(si, {
      product_id: p.id,
      // Bought-in items print brand + manufacturer part number (docs/standards.md §4).
      model: !p.is_manufactured && p.brand && p.mpn ? `${p.brand} ${p.mpn}` : p.sku,
      product_item_code: p.item_code,
      product_part_number: p.part_number,
      description: p.description || p.name,
      uom: p.uom,
      ...cost,
    });
  };
  const addWarranty = async (si: number) => {
    const years = Number(
      await ask(t('Additional warranty years'), {
        label: t('Years'),
        initial: '1',
        required: true,
      }),
    );
    if (!years) return;
    addLine(si, {
      model: 'Warranty extension',
      description: `${years} year${years > 1 ? 's' : ''} additional warranty`,
      cost_method: 'percent_of_cogs',
      cost_percent: String(years * Number(settings.data?.warranty_cost_pct_per_year ?? 9)),
      cost_currency: q.currency,
      shipping_pct: '0',
      margin_pct: settings.data?.warranty_margin_pct ?? '15',
    });
  };

  const save = () =>
    action.run(async () => {
      const put = (confirmReset: boolean) =>
        api<Quotation>(`/quotations/${id}`, {
          method: 'PUT',
          body: JSON.stringify({
            confirmReset,
            contactId: nul(header.contactId),
            projectName: header.projectName,
            projectReference: nul(header.projectReference),
            customerReference: nul(header.customerReference),
            quoteDate: header.quoteDate,
            validityDays: Number(header.validityDays) || 30,
            incoterms: nul(header.incoterms),
            paymentTerms: nul(header.paymentTerms),
            deliveryTerms: nul(header.deliveryTerms),
            warrantyTerms: nul(header.warrantyTerms),
            includesInstallation: header.scope !== 'supply',
            notes: nul(header.notes),
            summary: nul(header.summary),
            internalNotes: nul(header.internalNotes),
            contactEmail: nul(header.contactEmail),
            ...(canCost && { fxRates: parseFx(header.fx) }),
            options: optionsBody(options, canCost),
          }),
        });
      let saved: Quotation;
      try {
        saved = await put(false);
      } catch (e) {
        // An approved quote changed in price, scope or terms needs approval again (G23).
        if (!/back to draft/.test((e as Error).message)) throw e;
        if (!window.confirm((e as Error).message)) return undefined;
        saved = await put(true);
      }
      setData(saved);
      // The ERP's costing copy in OneDrive follows by itself (QUO-1).
      void sheet.reload();
      return saved;
    });
  /** Corrections to what lines say on a sent or accepted quote (prices stay). */
  const saveDetails = () =>
    action.run(async () => {
      let last: Quotation | null = null;
      for (const l of detailEdits)
        last = await api<Quotation>(`/quotations/${id}/lines/${l.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ model: l.model?.trim() || null, description: l.description }),
        });
      if (last) setData(last);
      return last;
    });
  const act = (path: string, body: object = {}) =>
    action.run(async () => {
      if (dirty && canEdit) {
        const saved = await save();
        if (!saved) return;
      }
      setData(
        await api<Quotation>(`/quotations/${id}/${path}`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      );
      void sheet.reload();
    });
  /** Submit for approval; an expired product certificate needs acknowledging first (QUO-3). */
  const submit = async () => {
    const blocking = (q.certificate_warnings ?? []).filter((w) => w.blocking);
    if (!blocking.length) return act('submit');
    const ok = await confirmAction(t('Submit with a certificate problem?'), {
      body: (
        <>
          <ul>
            {blocking.map((w) => (
              <li key={w.message}>{w.message}</li>
            ))}
          </ul>
          <p>{t('The approvers will see this warning on the quotation.')}</p>
        </>
      ),
      confirm: t('Submit anyway'),
    });
    if (ok) await act('submit', { acknowledgeCertificates: true });
  };
  const pdf = (variant: 'customer' | 'internal', optionId?: string) =>
    action.run(() =>
      openPdf(`/quotations/${id}/pdf?variant=${variant}${optionId ? `&optionId=${optionId}` : ''}`),
    );

  const h = (k: keyof Header) => ({
    value: header[k],
    disabled: !canEdit,
    onChange: (e: { target: { value: string } }) => setHeader({ ...header, [k]: e.target.value }),
  });

  return (
    <section className="page quote">
      <div className="toolbar">
        <Link to="/quotations">← Quotations</Link>
        {q.revisions.length > 1 && (
          <span className="muted">
            Revisions:{' '}
            {q.revisions.map((r) => (
              <a
                key={r.id}
                href={`#/quotations/${r.id}`}
                className={r.id === q.id ? 'current' : ''}
              >
                {' '}
                Rev {r.revision} ({r.status.replace('_', ' ')})
              </a>
            ))}
          </span>
        )}
      </div>
      <div className="toolbar sticky">
        <h2>
          {q.number}
          {q.revision > 0 && <span className="muted"> Rev {q.revision}</span>}
        </h2>
        <Status value={q.status} />
        <SheetLinks sheet={sheet} canCost={canCost} />
        <span className="grow" />
        {canDetail && detailEdits.length > 0 && (
          <button className="primary" onClick={saveDetails} disabled={action.busy}>
            Save line details
          </button>
        )}
        {canEdit && (
          <button
            onClick={save}
            disabled={action.busy || !dirty}
            className={dirty ? 'primary' : ''}
          >
            {dirty ? 'Save & recalculate' : 'Saved'}
          </button>
        )}
        {canManage && q.status === 'draft' && (
          <button className="primary" onClick={submit} disabled={action.busy}>
            Submit for approval
          </button>
        )}
        {canManage && q.status === 'pending_approval' && (
          <button onClick={() => act('withdraw')} disabled={action.busy}>
            Withdraw
          </button>
        )}
        <button onClick={() => pdf('customer')} disabled={action.busy}>
          PDF
        </button>
        <ProposalButton quotationId={q.id} />
        {canCost && (
          <button onClick={() => pdf('internal')} disabled={action.busy}>
            Costing sheet
          </button>
        )}
        {canManage && ['approved', 'sent', 'accepted'].includes(q.status) && !dirty && (
          <EmailButton
            type="quotation"
            id={q.id}
            primary={q.status === 'approved'}
            label={q.status === 'approved' ? t('Email to customer') : t('Email again')}
            onSent={() => void reload()}
          />
        )}
        {canManage && q.status === 'approved' && (
          <button
            onClick={() => act('send')}
            disabled={action.busy || dirty}
            title={t('Sent outside the ERP (for example by hand)')}
          >
            Mark as sent
          </button>
        )}
        {canConvert && ['approved', 'sent'].includes(q.status) && (
          <button
            className="primary"
            onClick={() => setConverting(true)}
            disabled={action.busy || dirty}
          >
            Convert to sales order
          </button>
        )}
        {canManage && ['approved', 'sent', 'rejected', 'declined'].includes(q.status) && (
          <button
            onClick={() => {
              const reason = window.prompt('Reason for the new revision (optional)');
              if (reason !== null) void act('revise', { reason: reason || null });
            }}
            disabled={action.busy}
          >
            New revision
          </button>
        )}
        {canManage && q.status === 'sent' && (
          <button
            onClick={() => {
              const reason = window.prompt('Why did the customer decline?');
              if (reason) void act('decline', { reason });
            }}
          >
            Declined
          </button>
        )}
      </div>
      <QuoteSummary q={q} />
      <ErrorText error={action.error} />
      <SheetPanel
        sheet={sheet}
        quoteId={q.id}
        canCost={canCost}
        canManage={canManage}
        onQuote={(n) => (n.id === q.id ? void reload() : go(`/quotations/${n.id}`))}
      />
      {q.warnings.map((w) => (
        <p key={w} className="warning">
          {w}
        </p>
      ))}
      {(q.certificate_warnings ?? []).length > 0 && (
        <div className="warning">
          <p>
            <strong>{t('Product certificates')}</strong>{' '}
            <a href="#/certificates">{t('Open certificates')}</a>
          </p>
          <ul>
            {q.certificate_warnings!.map((w) => (
              <li key={w.message}>{w.message}</li>
            ))}
          </ul>
        </div>
      )}
      {toCheck && (
        <div className="warning">
          <p>
            <strong>Check these lines against the archived quote.</strong> They come from the
            costing workbook, whose totals differ from what was quoted. The quoted price is kept.
          </p>
          <ul>
            {q.lines_review!.split('; ').map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
          {canManage && (
            <button onClick={() => act('lines-checked')} disabled={action.busy}>
              Mark lines checked
            </button>
          )}
        </div>
      )}
      {canDetail && (
        <p className="muted">
          Sent to the customer: you can correct a line&apos;s model and description here. To change
          prices or quantities, make a new revision.
        </p>
      )}
      {q.status === 'approved' && canEdit && (
        <p className="muted">
          Approved. Changing prices, quantities, descriptions, terms or costs sends it back to draft
          for re-approval; internal notes do not.
        </p>
      )}
      {q.sales_order && (
        <p>
          Converted to sales order{' '}
          <Link to={`/sales-orders/${q.sales_order.id}`}>{q.sales_order.number}</Link>.
        </p>
      )}
      {converting && (
        <Convert
          quotation={q}
          onCancel={() => setConverting(false)}
          onDone={(soId) => go(`/sales-orders/${soId}`)}
        />
      )}

      <ApprovalCard
        approval={q.approval}
        note={
          q.approval_amount &&
          `Approval amount (highest option before VAT): ${money(q.approval_amount, q.currency)}`
        }
      />

      <Card title="Customer and terms">
        <div className="grid">
          <Field label="Attention">
            <select {...h('contactId')}>
              <option value="">–</option>
              {customer.data?.contacts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Project name" wide>
            <input {...h('projectName')} />
          </Field>
          <Field label="Project ID">
            <input {...h('projectReference')} />
          </Field>
          <Field label="Customer reference">
            <input {...h('customerReference')} />
          </Field>
          <Field label="Date">
            <input type="date" {...h('quoteDate')} />
          </Field>
          <Field label={`Validity (days) · until ${date(q.valid_until)}`}>
            <input {...h('validityDays')} inputMode="numeric" />
          </Field>
          <Field label="Incoterms" wide>
            <input {...h('incoterms')} />
          </Field>
          <Field label="Payment" wide>
            <input {...h('paymentTerms')} />
          </Field>
          <Field label="Delivery" wide>
            <input {...h('deliveryTerms')} />
          </Field>
          <Field label="Warranty" wide>
            <input {...h('warrantyTerms')} />
          </Field>
          <Field label="Scope">
            <select {...h('scope')}>
              <option value="install">Supply and install</option>
              <option value="supply">Supply only</option>
            </select>
          </Field>
          <Field label="Proposal summary (first lines the customer reads)" wide>
            <textarea
              rows={3}
              {...h('summary')}
              placeholder="What we propose, why it fits the project, and the choice between the options."
            />
          </Field>
          <Field label="Notes printed on the quotation (scope, exclusions)" wide>
            <textarea rows={3} {...h('notes')} />
          </Field>
          <Field label="Your contact email">
            <input {...h('contactEmail')} />
          </Field>
          {canCost && (
            <Field label={`Exchange rates to ${q.currency}`}>
              <input {...h('fx')} placeholder="USD 3.685, EUR 4.02" />
            </Field>
          )}
          <Field label="Internal notes (never printed)" wide>
            <textarea
              rows={2}
              value={header.internalNotes}
              disabled={!canManage || !['draft', 'approved'].includes(q.status)}
              onChange={(e) => setHeader({ ...header, internalNotes: e.target.value })}
            />
          </Field>
        </div>
      </Card>

      <div className="tabs">
        {options.map((o, i) => (
          <button key={o.id} className={i === tab ? 'active' : ''} onClick={() => setTab(i)}>
            {o.name}
            <span className="muted"> {money(o.grand_total)}</span>
          </button>
        ))}
        {canEdit && (
          <button
            onClick={() => {
              const copy = structuredClone(option);
              copy.id = crypto.randomUUID();
              copy.name = `Option ${options.length + 1}`;
              copy.sections.forEach((s) => s.lines.forEach((l) => (l.id = newId())));
              setOptions([...options, copy]);
              setTab(options.length);
            }}
          >
            + Copy as new option
          </button>
        )}
      </div>

      <Card>
        <div className="grid">
          <Field label="Option name">
            <input
              value={option.name}
              disabled={!canEdit}
              onChange={(e) => setOption({ name: e.target.value })}
            />
          </Field>
          <Field label="Option description" wide>
            <input
              value={option.description ?? ''}
              disabled={!canEdit}
              onChange={(e) => setOption({ description: e.target.value })}
            />
          </Field>
          <Field label="Price basis">
            <select
              value={option.price_basis}
              disabled={!canEdit}
              onChange={(e) => setOption({ price_basis: e.target.value as Option['price_basis'] })}
            >
              <option value="delivered">Including shipping & customs</option>
              <option value="ex_works">Ex works</option>
            </select>
          </Field>
          <Field label="Project discount %">
            <input
              value={option.discount_pct}
              disabled={!canEdit}
              onChange={(e) => setOption({ discount_pct: e.target.value })}
              inputMode="decimal"
            />
          </Field>
          <Field label="Discount wording on the quotation" wide>
            <input
              value={option.discount_label ?? ''}
              disabled={!canEdit}
              placeholder="Special project discount 10%"
              onChange={(e) => setOption({ discount_label: e.target.value })}
            />
          </Field>
          <Field label="Key figures on the summary page (one 'Label: value' per line)" wide>
            <textarea
              rows={3}
              value={option.highlights ?? ''}
              disabled={!canEdit}
              placeholder={'Pixel pitch: 1.5 mm\nResolution: 3840 × 2160\nBrightness: 800 nits'}
              onChange={(e) => setOption({ highlights: e.target.value })}
            />
          </Field>
          {options.length > 1 && (
            <Field label="Recommended option">
              <label className="check">
                <input
                  type="checkbox"
                  checked={!!option.recommended}
                  disabled={!canEdit}
                  onChange={(e) =>
                    setOptions(
                      options.map((o, i) => ({
                        ...o,
                        recommended: i === tab ? e.target.checked : false,
                      })),
                    )
                  }
                />{' '}
                Mark this option as recommended
              </label>
            </Field>
          )}
        </div>
        {canEdit && options.length > 1 && (
          <button
            className="link"
            onClick={() => {
              if (!window.confirm(`Remove ${option.name}?`)) return;
              setOptions(options.filter((_, i) => i !== tab));
              setTab(0);
            }}
          >
            Remove this option
          </button>
        )}
      </Card>

      <div ref={linesRef}>
        {option.sections.map((s, si) => (
          <Card
            key={si}
            title={
              canEdit ? (
                <input
                  className="title"
                  value={s.title}
                  onChange={(e) => setSection(si, { title: e.target.value })}
                />
              ) : (
                s.title
              )
            }
            actions={
              <>
                <select
                  value={s.price_display}
                  disabled={!canEdit}
                  onChange={(e) =>
                    setSection(si, { price_display: e.target.value as Section['price_display'] })
                  }
                >
                  <option value="lump_sum">One price for the section</option>
                  <option value="itemized">Price per line</option>
                </select>
                <strong>{money(s.total)}</strong>
              </>
            }
          >
            <textarea
              className="section-desc"
              rows={2}
              placeholder="Configuration text printed under the heading"
              value={s.description ?? ''}
              disabled={!canEdit}
              onChange={(e) => setSection(si, { description: e.target.value })}
            />
            <div className="scroll" data-section={si}>
              <table className="lines">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Description</th>
                    <th className="num">Qty</th>
                    <th>Print</th>
                    {canCost && (
                      <>
                        <th className="num">Unit cost</th>
                        <th>Cur</th>
                        <th className="num">Supp. disc %</th>
                        <th className="num">Ship &amp; duty %</th>
                        <th className="num">Margin %</th>
                        <th className="num">Cost (AED)</th>
                      </>
                    )}
                    <th className="num">Price override</th>
                    <th className="num">Unit price</th>
                    <th className="num">Total</th>
                    {canEdit && <th />}
                  </tr>
                </thead>
                <tbody>
                  {s.lines.map((l, li) => {
                    const set = (patch: Partial<Line>) => setLine(si, li, patch);
                    const ro = !canEdit;
                    const words = ro && !canDetail;
                    return (
                      <tr key={l.id} className={l.print_mode === 'hidden' ? 'hidden-line' : ''}>
                        <td>
                          <input
                            value={l.model ?? ''}
                            disabled={words}
                            onChange={(e) => set({ model: e.target.value })}
                          />
                          {l.product_sku && (
                            <div className="muted" title="Linked to this product in the catalogue">
                              {l.product_item_code ?? `SKU ${l.product_sku}`}
                              {l.product_part_number && ` · ${l.product_part_number}`}
                            </div>
                          )}
                        </td>
                        <td className="desc">
                          <textarea
                            rows={2}
                            value={l.description}
                            disabled={words}
                            onChange={(e) => set({ description: e.target.value })}
                          />
                        </td>
                        <td className="num">
                          <input
                            className="n"
                            value={l.quantity}
                            disabled={ro}
                            onChange={(e) => set({ quantity: e.target.value })}
                          />
                          <div className="muted">{l.uom}</div>
                        </td>
                        <td>
                          <select
                            value={l.print_mode}
                            disabled={ro}
                            onChange={(e) =>
                              set({ print_mode: e.target.value as Line['print_mode'] })
                            }
                          >
                            <option value="show">Show</option>
                            <option value="hidden">Hide</option>
                          </select>
                        </td>
                        {canCost && (
                          <>
                            <td className="num">
                              {l.cost_method === 'percent_of_cogs' ? (
                                <>
                                  <input
                                    className="n"
                                    value={l.cost_percent ?? ''}
                                    disabled={ro}
                                    onChange={(e) => set({ cost_percent: e.target.value })}
                                  />
                                  <div className="muted">% of COGS</div>
                                </>
                              ) : (
                                <input
                                  className="n"
                                  value={l.unit_cost ?? ''}
                                  disabled={ro}
                                  onChange={(e) => set({ unit_cost: e.target.value })}
                                />
                              )}
                            </td>
                            <td>
                              <input
                                className="cur"
                                value={l.cost_currency ?? ''}
                                disabled={ro || l.cost_method === 'percent_of_cogs'}
                                onChange={(e) =>
                                  set({ cost_currency: e.target.value.toUpperCase() })
                                }
                              />
                            </td>
                            <td className="num">
                              <input
                                className="n"
                                value={l.supplier_discount_pct ?? ''}
                                disabled={ro}
                                onChange={(e) => set({ supplier_discount_pct: e.target.value })}
                              />
                            </td>
                            <td className="num">
                              <input
                                className="n"
                                value={l.shipping_pct ?? ''}
                                disabled={ro}
                                onChange={(e) => set({ shipping_pct: e.target.value })}
                              />
                            </td>
                            <td className="num">
                              <input
                                className="n"
                                value={l.margin_pct ?? ''}
                                disabled={ro}
                                onChange={(e) => set({ margin_pct: e.target.value })}
                              />
                            </td>
                            <td className="num muted">{money(l.line_cost)}</td>
                          </>
                        )}
                        <td className="num">
                          <input
                            className="n"
                            value={(l.unit_price_override ?? '').replace(/\.(\d\d\d*?)0+$/, '.$1')}
                            placeholder="auto"
                            disabled={ro}
                            onChange={(e) => set({ unit_price_override: e.target.value || null })}
                          />
                        </td>
                        <td className="num">{money(l.unit_price)}</td>
                        <td className="num">
                          <strong>{money(l.line_total)}</strong>
                          {canCost && Number(l.line_total) > 0 && l.line_cost && (
                            <div className="muted">
                              {pct(
                                ((Number(l.line_total) - Number(l.line_cost)) /
                                  Number(l.line_total)) *
                                  100,
                              )}
                            </div>
                          )}
                        </td>
                        {canEdit && (
                          <td className="actions">
                            <button
                              aria-label="Remove line"
                              onClick={() =>
                                setSection(si, { lines: s.lines.filter((_, j) => j !== li) })
                              }
                            >
                              ✕
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {canEdit && (
              <div className="buttons">
                <select value="" onChange={(e) => void addProduct(si, e.target.value)}>
                  <option value="">+ Add product…</option>
                  {products.data?.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.sku} · {p.name}
                    </option>
                  ))}
                </select>
                <button onClick={() => addLine(si, {})}>+ Free-text line</button>
                <button onClick={() => void pasteLines(si)}>
                  <Icon name="upload" size={15} /> {t('Paste from Excel')}
                </button>
                {canCost && <button onClick={() => addWarranty(si)}>+ Warranty extension</button>}
                <span className="grow" />
                <button
                  className="link"
                  onClick={() =>
                    setOption({
                      sections: [
                        ...option.sections,
                        {
                          id: newId(),
                          title: 'New section',
                          description: '',
                          price_display: 'lump_sum',
                          total: '0',
                          lines: [],
                        },
                      ],
                    })
                  }
                >
                  + Section
                </button>
                {option.sections.length > 1 && (
                  <button
                    className="link"
                    onClick={() =>
                      setOption({ sections: option.sections.filter((_, j) => j !== si) })
                    }
                  >
                    Remove section
                  </button>
                )}
              </div>
            )}
          </Card>
        ))}
      </div>

      <Card title={`${option.name} totals${dirty ? ' (save to recalculate)' : ''}`}>
        <div className="totals">
          <dl>
            <dt>Total</dt>
            <dd>{money(option.subtotal, q.currency)}</dd>
            {Number(option.discount_amount) > 0 && (
              <>
                <dt>
                  {option.discount_label || `Project discount ${plain(option.discount_pct)}%`}
                </dt>
                <dd>– {money(option.discount_amount)}</dd>
                <dt>After discount</dt>
                <dd>{money(option.net_total)}</dd>
              </>
            )}
            <dt>VAT {plain(q.vat_rate)}%</dt>
            <dd>{money(option.vat_amount)}</dd>
            <dt>
              <strong>Total including VAT</strong>
            </dt>
            <dd>
              <strong>{money(option.grand_total, q.currency)}</strong>
            </dd>
          </dl>
          {canCost && (
            <dl className="internal">
              <dt>COGS ex works</dt>
              <dd>{money(option.cost_ex_works)}</dd>
              <dt>Shipping & customs estimate</dt>
              <dd>
                {money(Number(option.cost_delivered ?? 0) - Number(option.cost_ex_works ?? 0))}
              </dd>
              <dt>COGS incl. shipping</dt>
              <dd>{money(option.cost_delivered)}</dd>
              <dt>Price ex works</dt>
              <dd>{money(option.price_ex_works)}</dd>
              <dt>Profit after discount</dt>
              <dd>
                {money(
                  Number(option.net_total) -
                    Number(
                      option.price_basis === 'delivered'
                        ? option.cost_delivered
                        : option.cost_ex_works,
                    ),
                )}
              </dd>
              <dt>
                <strong>Margin after discount</strong>
              </dt>
              <dd>
                <strong>{pct(option.margin_pct)}</strong>
              </dd>
            </dl>
          )}
        </div>
        <button onClick={() => pdf('customer', option.id)} disabled={action.busy}>
          PDF of {option.name} only
        </button>
      </Card>
      {q.can_see_costs && (
        <RecordWorkbooks entityType="quotation" entityId={q.id} canCreate={canManage} />
      )}
      <RecordFiles entityType="quotation" entityId={q.id} />
      <RecordTimeline entityType="quotation" entityId={id} />
    </section>
  );
}

function Convert({
  quotation,
  onCancel,
  onDone,
}: {
  quotation: Quotation;
  onCancel: () => void;
  onDone: (id: string) => void;
}) {
  const [optionId, setOptionId] = useState(quotation.options[0]?.id ?? '');
  const [po, setPo] = useState('');
  const [poDate, setPoDate] = useState('');
  const [delivery, setDelivery] = useState('');
  const [poAmount, setPoAmount] = useState('');
  const [reason, setReason] = useState('');
  // Order review checklist (G3): each point of the PO against the quote.
  const [review, setReview] = useState<
    Partial<Record<OrderReviewKey, { matches: boolean; note: string }>>
  >({});
  const action = useAction();
  const chosen = quotation.options.find((o) => o.id === optionId);
  const net = Number(chosen?.net_total ?? 0);
  const difference = poAmount ? Number(poAmount) - net : 0;
  const offBy = poAmount && Math.abs(difference) > 0.005;
  const reviewed = ORDER_REVIEW_ITEMS.every((i) => {
    const a = review[i.key];
    return a && (a.matches || a.note.trim());
  });
  return (
    <Card title="Convert to sales order">
      <p className="muted">
        Order review: enter the customer's PO as it is written and compare it with the quote point
        by point. A PO that differs from the accepted option needs a reason. Attach the PO file
        (category "Contract / PO") to the order before the project is kicked off.
      </p>
      <div className="grid">
        <Field label="Option the customer accepted">
          <select value={optionId} onChange={(e) => setOptionId(e.target.value)}>
            {quotation.options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} · {money(o.grand_total, quotation.currency)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Customer PO number">
          <input value={po} onChange={(e) => setPo(e.target.value)} />
        </Field>
        <Field label="PO date">
          <input type="date" value={poDate} onChange={(e) => setPoDate(e.target.value)} />
        </Field>
        <Field label="Requested delivery">
          <input type="date" value={delivery} onChange={(e) => setDelivery(e.target.value)} />
        </Field>
        <Field label={`PO amount before VAT (${quotation.currency})`}>
          <input
            inputMode="decimal"
            value={poAmount}
            placeholder={chosen?.net_total ?? ''}
            onChange={(e) => setPoAmount(e.target.value.replace(/[^0-9.]/g, ''))}
          />
          {offBy && (
            <small>
              {difference > 0 ? 'Above' : 'Below'} the accepted option by{' '}
              {money(String(Math.abs(difference).toFixed(2)), quotation.currency)}
            </small>
          )}
        </Field>
        {offBy && (
          <Field label="Reason for the difference">
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        )}
      </div>
      <table className="lines">
        <thead>
          <tr>
            <th>{t('Customer PO against the quote')}</th>
            <th>{t('Same as quote')}</th>
            <th>{t('Different')}</th>
            <th>{t('What differs')}</th>
          </tr>
        </thead>
        <tbody>
          {ORDER_REVIEW_ITEMS.map((i) => {
            const a = review[i.key];
            const answer = (matches: boolean) =>
              setReview({ ...review, [i.key]: { matches, note: a?.note ?? '' } });
            return (
              <tr key={i.key}>
                <td>{t(i.label)}</td>
                <td>
                  <input
                    type="radio"
                    name={`review-${i.key}`}
                    aria-label={`${i.label}: ${t('same as quote')}`}
                    checked={a?.matches === true}
                    onChange={() => answer(true)}
                  />
                </td>
                <td>
                  <input
                    type="radio"
                    name={`review-${i.key}`}
                    aria-label={`${i.label}: ${t('different')}`}
                    checked={a?.matches === false}
                    onChange={() => answer(false)}
                  />
                </td>
                <td>
                  {a?.matches === false && (
                    <input
                      value={a.note}
                      aria-label={`${i.label}: ${t('what differs')}`}
                      onChange={(e) =>
                        setReview({ ...review, [i.key]: { matches: false, note: e.target.value } })
                      }
                    />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !optionId || !reviewed}
          onClick={() =>
            action.run(async () => {
              const so = await api<{ id: string }>(`/quotations/${quotation.id}/convert`, {
                method: 'POST',
                body: JSON.stringify({
                  optionId,
                  customerPoNumber: po || null,
                  customerPoDate: poDate || null,
                  requestedDelivery: delivery || null,
                  customerPoAmount: poAmount || null,
                  poDifferenceReason: offBy ? reason || null : null,
                  review: ORDER_REVIEW_ITEMS.map((i) => ({
                    key: i.key,
                    matches: review[i.key]!.matches,
                    note: review[i.key]!.matches ? null : review[i.key]!.note.trim(),
                  })),
                }),
              });
              onDone(so.id);
            })
          }
        >
          Create sales order
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </Card>
  );
}

/** The facts a reader needs before the form: who, what, how much, until when. */
function QuoteSummary({ q }: { q: Quotation }) {
  const totals = q.options.map((o) => Number(o.grand_total ?? 0));
  const margins = q.options
    .map((o) => o.margin_pct)
    .filter((m): m is string => m !== null && m !== undefined)
    .map(Number);
  const range = (vs: number[], f: (v: number) => string) => {
    if (!vs.length) return '–';
    const lo = Math.min(...vs);
    const hi = Math.max(...vs);
    return lo === hi ? f(lo) : `${f(lo)} – ${f(hi)}`;
  };
  const open = ['draft', 'pending_approval', 'approved', 'sent'].includes(q.status);
  const expired = open && q.valid_until < new Date().toISOString().slice(0, 10);
  return (
    <dl className="record-summary">
      <div className="span">
        <dt>{t('Customer')}</dt>
        <dd>
          <Link to={`/customers/${q.customer_id}`}>{q.customer.name}</Link>
          {q.contact && <small>{q.contact.name}</small>}
        </dd>
      </div>
      <div className="span">
        <dt>{t('Project')}</dt>
        <dd>
          {q.project_name || '–'}
          {q.deal && (
            <small>
              <Link to={`/tenders/${q.deal.id}`}>
                {t('Deal')} {q.deal.deal_no}
              </Link>
            </small>
          )}
          {(q.project_reference || q.opportunity_id) && (
            <small>
              {q.project_reference}
              {q.project_reference && q.opportunity_id && ' · '}
              {q.opportunity_id && (
                <Link to={`/opportunities/${q.opportunity_id}`}>{t('Opportunity')}</Link>
              )}
            </small>
          )}
        </dd>
      </div>
      <div>
        <dt>
          {q.options.length > 1
            ? t('{n} options, incl. VAT', { n: q.options.length })
            : t('Total incl. VAT')}
        </dt>
        <dd className="num">
          {totals.length > 1 && <small className="lead">{t('up to')}</small>}
          <span className="cur">{q.currency}</span>{' '}
          {money(totals.length ? Math.max(...totals) : null)}
        </dd>
      </div>
      {q.can_see_costs && (
        <div>
          <dt>{t('Margin')}</dt>
          <dd className="num">{range(margins, (v) => pct(v))}</dd>
        </div>
      )}
      <div>
        <dt>{t('Valid until')}</dt>
        <dd className={expired ? 'warn-text' : undefined}>
          {date(q.valid_until)}
          {expired && <small>{t('Expired')}</small>}
        </dd>
      </div>
    </dl>
  );
}
