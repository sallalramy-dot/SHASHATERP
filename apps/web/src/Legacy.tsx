import { useState } from 'react';
import { ErrorText, Link, date, go, labelOf, money, openPdf, useApi } from './ui';

export interface LegacyDoc {
  id: string;
  document_type: string;
  number: string;
  document_date: string | null;
  customer_id: string | null;
  supplier_id: string | null;
  customer_name: string | null;
  supplier_name: string | null;
  party_name: string | null;
  project_ref: string | null;
  currency: string;
  total_amount: string | null;
  source_path: string;
  data: Record<string, unknown>;
}

const text = (v: unknown) => (typeof v === 'string' && v ? v : null);

/** Row id given to a legacy document inside a live list. */
export const LEGACY_PREFIX = 'legacy:';
export const isLegacy = (row: { id: string }) => row.id.startsWith(LEGACY_PREFIX);
/** Open a live-list row: legacy rows go to the archived document's page. */
export const openRow = (row: { id: string }, live: (id: string) => string) =>
  go(isLegacy(row) ? `/legacy/${row.id.slice(LEGACY_PREFIX.length)}` : live(row.id));

/**
 * Pre-ERP documents of one type, shaped as rows of a live list so they sit
 * in the same table (status "legacy"). Empty when the reader may not see
 * them or nothing was migrated.
 */
export function useLegacyRows<T>(type: string, toRow: (d: LegacyDoc) => T): T[] {
  const docs = useApi<LegacyDoc[]>(`/migration/history?type=${type}`);
  return docs.error || !docs.data ? [] : docs.data.map(toRow);
}

/** Live rows followed by the legacy ones, once the live rows have loaded. */
export const withLegacy = <T,>(live: T[] | null, legacy: T[]) =>
  live ? [...live, ...legacy] : null;

export const legacyNet = (d: LegacyDoc) => text(d.data.net) ?? d.total_amount ?? '0';
export const partyOf = (d: LegacyDoc) =>
  d.customer_name ?? d.supplier_name ?? d.party_name ?? text(d.data.customer) ?? '';
export const projectOf = (d: LegacyDoc) =>
  text(d.data.linked_project) ?? text(d.data.title) ?? text(d.data.project) ?? '';

/**
 * Documents from before the ERP (quotes, POs and invoices kept in OneDrive),
 * shown under the live list or on a customer, supplier or project page. They
 * are read-only: they never post to the ledger, VAT or stock.
 */
export function LegacyHistory({
  type,
  customerId,
  supplierId,
  search,
  title = 'Before the ERP',
}: {
  type?: string;
  customerId?: string;
  supplierId?: string;
  search?: string;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const qs = new URLSearchParams();
  if (type) qs.set('type', type);
  if (customerId) qs.set('customerId', customerId);
  if (supplierId) qs.set('supplierId', supplierId);
  const term = (filter.trim().length > 1 ? filter : (search ?? '')).trim();
  if (term) qs.set('search', term);
  const docs = useApi<LegacyDoc[]>(`/migration/history?${qs}`);
  // No access, or nothing migrated yet: show nothing rather than an error.
  if (docs.error || !docs.data || (docs.data.length === 0 && !filter)) return null;
  return (
    <section className="legacy">
      <div className="toolbar">
        <button className="link" onClick={() => setOpen(!open)}>
          <strong>
            {open ? '▾' : '▸'} {title} · {docs.data.length}
            {docs.data.length === 500 ? '+' : ''} legacy documents
          </strong>
        </button>
        {open && (
          <input
            placeholder="Search number, party or project"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        )}
      </div>
      {open && (
        <>
          <p className="muted">
            Imported from OneDrive. Read-only: they do not post to the ledger, VAT or stock.
          </p>
          <table>
            <thead>
              <tr>
                <th>Number</th>
                {(!type || type.includes(',')) && <th>Type</th>}
                <th>Date</th>
                <th>Party</th>
                <th>Project</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {docs.data.map((d) => (
                <LegacyRow
                  key={d.id}
                  d={d}
                  showType={!type || type.includes(',')}
                  onProject={setFilter}
                />
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

/** Opens the original PDF or spreadsheet from the source folder. */
export function OpenFile({ path }: { path: string }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        className="link"
        title={error ?? 'Open the original file'}
        onClick={(e) => {
          e.stopPropagation();
          openPdf(path).then(
            () => setError(null),
            (err: Error) => setError(err.message),
          );
        }}
      >
        Open file
      </button>
      {error && <span className="error"> {error}</span>}
    </>
  );
}

function LegacyRow({
  d,
  showType,
  onProject,
}: {
  d: LegacyDoc;
  showType: boolean;
  onProject: (ref: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <tr>
        <td>
          <strong>{d.number}</strong> <span className="tag">Legacy</span>
          {d.document_type === 'costing_sheet' && (
            <>
              {' '}
              <button className="link" onClick={() => setOpen(!open)}>
                {open ? 'Hide costing' : 'View costing'}
              </button>
            </>
          )}
          <div className="muted">
            <OpenFile path={`/migration/history/${d.id}/file`} /> {d.source_path}
          </div>
          {text(d.data.review_flags) && <div className="flag">{text(d.data.review_flags)}</div>}
        </td>
        {showType && <td>{labelOf(d.document_type)}</td>}
        <td>{date(d.document_date)}</td>
        <td>
          {d.customer_id ? (
            <Link to={`/customers/${d.customer_id}`}>{d.customer_name}</Link>
          ) : d.supplier_id ? (
            <Link to={`/suppliers/${d.supplier_id}`}>{d.supplier_name}</Link>
          ) : (
            (d.party_name ?? '')
          )}
        </td>
        <td>
          {d.project_ref && (
            <button className="link" onClick={() => onProject(d.project_ref!)}>
              {d.project_ref}
            </button>
          )}
          <div className="muted">
            {text(d.data.linked_project) ?? text(d.data.title) ?? text(d.data.project)}
          </div>
        </td>
        <td className="num">{money(d.total_amount, d.currency)}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={showType ? 6 : 5}>
            <CostingSheet data={d.data} />
          </td>
        </tr>
      )}
    </>
  );
}

interface CostingLine {
  model?: string;
  description?: string;
  client_description?: string;
  quantity?: number;
  unit_cost?: number;
  supplier_discount?: number;
  shipping_pct?: number;
  margin?: number;
  unit_price_exworks?: number;
  total_price_exworks?: number;
  total_price_delivered?: number;
  total_aed?: number;
  total_aed_delivered?: number;
  discount_line?: boolean;
}
interface CostingOption {
  tab: string;
  lines: CostingLine[];
  total_cost?: number;
  total_price?: number;
  gross_margin_exworks?: number;
  gross_margin_delivered?: number;
  usd_rate?: number;
  notes?: string[];
}

const n = (v?: number, digits = 0) =>
  v === undefined || v === null
    ? ''
    : v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
const p = (v?: number) => (v === undefined || v === null ? '' : `${Math.round(v * 1000) / 10}%`);

/** The costing tabs of a pre-ERP quote workbook: lines, margins and totals per option. */
export function CostingSheet({ data }: { data: Record<string, unknown> }) {
  const options = (data.options as CostingOption[] | undefined) ?? [];
  if (!options.length) return <p className="muted">No costing tab was read from this workbook.</p>;
  return (
    <div className="costing-sheet">
      {options.map((o) => (
        <div key={o.tab}>
          <h4>
            {o.tab}
            <span className="muted">
              {' '}
              · cost {n(o.total_cost)} · price {n(o.total_price)} · gross margin{' '}
              {p(o.gross_margin_exworks)}
              {o.usd_rate ? ` · USD rate ${o.usd_rate}` : ''}
            </span>
          </h4>
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th className="num">Qty</th>
                <th className="num">Unit cost</th>
                <th className="num">Disc.</th>
                <th className="num">Shipping</th>
                <th className="num">Margin</th>
                <th className="num">Unit price ex works</th>
                <th className="num">Total ex works</th>
                <th className="num">Total AED</th>
              </tr>
            </thead>
            <tbody>
              {o.lines
                .filter((l) => !l.discount_line)
                .map((l, i) => (
                  <tr key={i}>
                    <td>
                      <strong>{l.model ?? l.client_description}</strong>
                      {l.description && (
                        <div className="muted" title={l.description}>
                          {l.description.length > 140
                            ? `${l.description.slice(0, 140)}…`
                            : l.description}
                        </div>
                      )}
                    </td>
                    <td className="num">{n(l.quantity, 2)}</td>
                    <td className="num">{n(l.unit_cost, 2)}</td>
                    <td className="num">{p(l.supplier_discount)}</td>
                    <td className="num">{p(l.shipping_pct)}</td>
                    <td className="num">{p(l.margin)}</td>
                    <td className="num">{n(l.unit_price_exworks, 2)}</td>
                    <td className="num">{n(l.total_price_exworks, 2)}</td>
                    <td className="num">{n(l.total_aed, 2)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

interface LegacyDetail extends LegacyDoc {
  related: LegacyDoc[];
}

const FIELDS: [string, string][] = [
  ['customer', 'Customer'],
  ['supplier', 'Supplier'],
  ['end_client', 'End client'],
  ['project_id', 'Project ID'],
  ['quotation', 'Quotation'],
  ['po_reference', 'Customer PO'],
  ['payment_terms', 'Payment terms'],
  ['delivery', 'Delivery'],
  ['validity', 'Validity'],
  ['net', 'Net'],
  ['vat', 'VAT'],
  ['total', 'Total'],
  ['link_basis', 'Linked by'],
];

/** One document from before the ERP, with the rest of its project around it. */
export function LegacyDocumentPage({ id }: { id: string }) {
  const { data: d, error } = useApi<LegacyDetail>(`/migration/history/${id}`);
  if (error) return <ErrorText error={error} />;
  if (!d) return null;
  const costing =
    d.document_type === 'costing_sheet'
      ? d
      : d.related.find((r) => r.document_type === 'costing_sheet');
  const flags = text(d.data.review_flags);
  return (
    <section>
      <div className="toolbar">
        <h2>
          {d.number} <span className="tag">Legacy</span>
        </h2>
        <span className="muted grow">{labelOf(d.document_type)}</span>
        <button onClick={() => history.back()}>Back</button>
      </div>
      <p className="muted">
        From before the ERP, imported from OneDrive. Read-only: it does not post to the ledger, VAT
        or stock.
      </p>
      {flags && <p className="flag">{flags}</p>}
      <dl className="facts">
        <dt>Date</dt>
        <dd>{date(d.document_date)}</dd>
        <dt>Party</dt>
        <dd>
          {d.customer_id ? (
            <Link to={`/customers/${d.customer_id}`}>{partyOf(d)}</Link>
          ) : d.supplier_id ? (
            <Link to={`/suppliers/${d.supplier_id}`}>{partyOf(d)}</Link>
          ) : (
            partyOf(d) || '—'
          )}
        </dd>
        <dt>Project</dt>
        <dd>
          {d.project_ref} <span className="muted">{projectOf(d)}</span>
        </dd>
        {FIELDS.filter(([k]) => text(d.data[k]) && !['customer', 'supplier'].includes(k)).map(
          ([k, label]) => (
            <div key={k} style={{ display: 'contents' }}>
              <dt>{label}</dt>
              <dd>
                {['net', 'vat', 'total'].includes(k)
                  ? money(text(d.data[k]), d.currency)
                  : text(d.data[k])}
              </dd>
            </div>
          ),
        )}
        <dt>Original file</dt>
        <dd>
          <OpenFile path={`/migration/history/${d.id}/file`} />{' '}
          <span className="muted">{d.source_path}</span>
        </dd>
      </dl>
      {costing && (
        <>
          <h3>
            Costing sheet{' '}
            {costing !== d && <OpenFile path={`/migration/history/${costing.id}/file`} />}
          </h3>
          <CostingSheet data={costing.data} />
        </>
      )}
      {d.related.filter((r) => r !== costing).length > 0 && (
        <>
          <h3>Same project</h3>
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Type</th>
                <th>Date</th>
                <th>Party</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {d.related
                .filter((r) => r !== costing)
                .map((r) => (
                  <tr key={r.id} className="clickable" onClick={() => go(`/legacy/${r.id}`)}>
                    <td>
                      <strong>{r.number}</strong>
                    </td>
                    <td>{labelOf(r.document_type)}</td>
                    <td>{date(r.document_date)}</td>
                    <td>{partyOf(r)}</td>
                    <td className="num">{money(r.total_amount, r.currency)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

interface YearRow {
  type: string;
  year: string | null;
  count: number;
  amount: number;
  otherCurrency: number;
}

const SUMMARY_COLS: [string, string][] = [
  ['quotation', 'Quoted'],
  ['customer_po', 'Customer POs'],
  ['customer_invoice', 'Invoiced (net)'],
  ['supplier_po', 'Bought'],
];

/** Sales and purchasing by year from the migrated documents (AED). */
export function SalesHistoryCard() {
  const { data } = useApi<YearRow[]>('/migration/history/summary');
  if (!data?.length) return null;
  const cols = SUMMARY_COLS.filter(([t]) => data.some((r) => r.type === t));
  const years = [...new Set(data.map((r) => r.year ?? '—'))].sort().reverse();
  const cell = (type: string, year: string) =>
    data.find((r) => r.type === type && (r.year ?? '—') === year);
  return (
    <section className="card wide">
      <div className="card-head">
        <h3 className="grow">Sales history before the ERP</h3>
        <span className="muted">From migrated documents, AED</span>
      </div>
      <table>
        <thead>
          <tr>
            <th>Year</th>
            {cols.map(([t, label]) => (
              <th key={t} className="num">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {years.map((y) => (
            <tr key={y}>
              <td>{y}</td>
              {cols.map(([t]) => {
                const c = cell(t, y);
                return (
                  <td key={t} className="num">
                    {c ? money(String(c.amount)) : ''}
                    {c && <div className="muted">{c.count} docs</div>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
