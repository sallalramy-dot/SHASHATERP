import { useState } from 'react';
import { Link, date, labelOf, money, openPdf, useApi } from './ui';

interface LegacyDoc {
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
