import { useEffect, useState } from 'react';
import { signedInAccount, signIn, type MicrosoftApp } from './excel/graphEdit';
import { writeCostingToExcel, type LayoutTab, type Option } from './excel/costingWriteBack';
import { api } from './api';
import { TrnValue } from './Trn';
import { OpenInExcel, isSheet, sheetHref, useOneDriveChanges } from './OneDrive';
import { toast } from './feedback';
import {
  ErrorText,
  Link,
  Status,
  date,
  go,
  labelOf,
  money,
  openPdf,
  useAction,
  useApi,
} from './ui';

export interface LegacyDoc {
  revision: number;
  /** The live document it became at go-live, if any. */
  promoted_id?: string | null;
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
  /** The file in Excel online / OneDrive, when Microsoft 365 is connected. */
  source_web_url?: string | null;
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
  // A document converted at go-live is listed as its live self.
  return docs.error || !docs.data ? [] : docs.data.filter((d) => !d.promoted_id).map(toRow);
}

/** Live rows followed by the legacy ones, once the live rows have loaded. */
export const withLegacy = <T,>(live: T[] | null, legacy: T[]) =>
  live ? [...live, ...legacy] : null;

/** Status of a legacy row in a live list. */
export const legacyStatus = (d: LegacyDoc) => (d.data.cancelled === true ? 'cancelled' : 'legacy');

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
  /** Currency of the unit cost and the line's prices; default: the tab's currency. */
  cost_currency?: string | null;
  currency_issue?: string;
}
interface CostingOption {
  tab: string;
  lines: CostingLine[];
  total_cost?: number;
  total_price?: number;
  gross_margin_exworks?: number;
  gross_margin_delivered?: number;
  usd_rate?: number;
  /** Rates to AED for other currencies used on this tab. */
  fx?: Record<string, number> | null;
  notes?: string[];
}

/** A tab with a USD rate prices in USD (its AED column is price × rate); otherwise AED. */
const tabCur = (o: CostingOption) => (o.usd_rate ? 'USD' : 'AED');
const lineCur = (o: CostingOption, l: CostingLine) => (l.cost_currency || tabCur(o)).toUpperCase();
/** Rates to AED shown under a tab: USD from the sheet, others added in the ERP. */
const ratesText = (o: CostingOption) =>
  [
    o.usd_rate ? `1 USD = ${o.usd_rate} AED` : null,
    ...Object.entries(o.fx ?? {})
      .filter(([c]) => c !== 'USD' || !o.usd_rate)
      .map(([c, r]) => `1 ${c} = ${r} AED`),
  ]
    .filter(Boolean)
    .join(' · ');
const CURRENCIES = ['AED', 'USD', 'EUR', 'GBP', 'CNY', 'SAR', 'JPY', 'CHF', 'INR'];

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
              · cost {tabCur(o)} {n(o.total_cost)} · price {tabCur(o)} {n(o.total_price)} · gross
              margin {p(o.gross_margin_exworks)}
              {ratesText(o) ? ` · ${ratesText(o)}` : ''}
            </span>
          </h4>
          {!o.usd_rate && o.lines.some((l) => !l.cost_currency && !l.discount_line) && (
            <p className="muted">
              The sheet does not state a currency for this tab and has no USD rate: costs are read
              as AED. Set the currency per line under Edit costing if they are not.
            </p>
          )}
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
                <th className="num">Total (AED)</th>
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
                    <td className="num">
                      <span className="muted">{lineCur(o, l)}</span> {n(l.unit_cost, 2)}
                    </td>
                    <td className="num">{p(l.supplier_discount)}</td>
                    <td className="num">{p(l.shipping_pct)}</td>
                    <td className="num">{p(l.margin)}</td>
                    <td className="num">
                      <span className="muted">{lineCur(o, l)}</span> {n(l.unit_price_exworks, 2)}
                    </td>
                    <td className="num">
                      <span className="muted">{lineCur(o, l)}</span> {n(l.total_price_exworks, 2)}
                    </td>
                    <td className="num">
                      {l.currency_issue ? (
                        <span className="flag" title={l.currency_issue}>
                          no rate
                        </span>
                      ) : (
                        n(l.total_aed, 2)
                      )}
                    </td>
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
  outcome?: 'won' | 'active' | 'lost';
  outcome_set?: boolean;
}

/** Save an edit of a legacy document (a new revision) and open the new revision. */
const revise = async (id: string, body: Record<string, unknown>) => {
  const row = await api<{ id: string }>(`/migration/history/${id}/revise`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  go(`/legacy/${row.id}`);
};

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
  const { data: d, error, reload } = useApi<LegacyDetail>(`/migration/history/${id}`);
  // A costing workbook saved in Excel comes back as a new revision: follow it.
  useOneDriveChanges((e) => {
    if (e.kind !== 'costing' || !d || !e.id) return;
    if (e.number !== d.number && e.number !== d.project_ref) return;
    if (e.message) return toast(`${e.number}: ${e.message}`, 'info');
    toast(`${e.number}: updated from Excel (revision ${e.revision})`, 'info');
    if (e.previous_id === d.id) go(`/legacy/${e.id}`);
    else void reload();
  });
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
      {d.data.cancelled === true && <p className="flag">Marked as cancelled: not counted.</p>}
      {d.data.voided === true && (
        <p className="flag">Removed from the lists and totals (kept on record).</p>
      )}
      <InquiryLink number={d.document_type === 'quotation' ? d.number : d.project_ref} />
      {d.outcome && <OutcomeEditor d={d} />}
      <RecordActions d={d} />
      {text(d.data.edited_at) && (
        <p className="muted">
          Edited in the ERP on {date(text(d.data.edited_at))}
          {text(d.data.edit_note) && `: ${text(d.data.edit_note)}`} (revision {d.revision}; the
          imported original is kept)
        </p>
      )}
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
        {text(d.data.customer_trn ?? d.data.supplier_trn) && (
          <>
            <dt>TRN on the document</dt>
            <dd>
              <TrnValue trn={text(d.data.customer_trn ?? d.data.supplier_trn)} />
            </dd>
          </>
        )}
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
          {d.source_web_url && isWorkbook(d.source_path) && (
            <OpenInExcel webUrl={d.source_web_url} path={d.source_path} />
          )}{' '}
          <OpenFile path={`/migration/history/${d.id}/file`} />{' '}
          <span className="muted">{d.source_path}</span>
        </dd>
      </dl>
      {costing && (
        <>
          <h3>
            Costing sheet{' '}
            {costing.source_web_url && (
              <OpenInExcel webUrl={costing.source_web_url} path={costing.source_path} />
            )}{' '}
            {costing !== d && <OpenFile path={`/migration/history/${costing.id}/file`} />}
          </h3>
          {text(costing.data.excel_saved_at) && (
            <p className="muted">
              Follows the Excel workbook: last saved there {date(text(costing.data.excel_saved_at))}{' '}
              (revision {costing.revision}). Edit it here or in the sheet: an edit saved here is
              written into the workbook too, and each save in the sheet or Excel comes back as the
              next revision.
            </p>
          )}
          <CostingEditable doc={costing} />
        </>
      )}
      <ProjectFiles id={d.id} />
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

/** Won, still active or lost: worked out from the orders on file, or set by hand. */
function OutcomeEditor({ d }: { d: LegacyDetail }) {
  const [editing, setEditing] = useState(false);
  const [outcome, setOutcome] = useState<string>(d.outcome ?? 'active');
  const [note, setNote] = useState(text(d.data.outcome_note) ?? '');
  const action = useAction();
  return (
    <div className="toolbar">
      <span>Outcome:</span> <Status value={d.outcome!} />
      <span className="muted">
        {d.outcome_set
          ? `set by hand${text(d.data.outcome_note) ? `: ${text(d.data.outcome_note)}` : ''}`
          : d.outcome === 'won'
            ? 'a customer PO or invoice is on file'
            : d.outcome === 'lost'
              ? 'no PO within a year'
              : 'recent quote'}
      </span>
      {!editing ? (
        <button className="link" onClick={() => setEditing(true)}>
          Change
        </button>
      ) : (
        <>
          <select value={outcome} onChange={(e) => setOutcome(e.target.value)}>
            <option value="won">Won</option>
            <option value="active">Still active</option>
            <option value="lost">Lost</option>
            <option value="auto">Work it out (PO on file / age)</option>
          </select>
          <input
            placeholder="Reason (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button
            className="primary"
            disabled={action.busy}
            onClick={() =>
              action.run(() =>
                revise(d.id, {
                  outcome: outcome === 'auto' ? null : outcome,
                  outcomeNote: note || null,
                  note: `Outcome set to ${outcome}`,
                }),
              )
            }
          >
            Save
          </button>
          <button onClick={() => setEditing(false)}>Cancel</button>
          <ErrorText error={action.error} />
        </>
      )}
    </div>
  );
}

type EditLine = CostingLine & { [k: string]: unknown };
interface EditOption extends Omit<CostingOption, 'lines'> {
  lines: EditLine[];
  [k: string]: unknown;
}

/**
 * The costing sheet, editable in place: change quantity, unit cost, discount,
 * shipping or margin, add or remove lines. Prices and totals are recalculated
 * by the server the way the SHASHAT sheet does, and saved as a new revision.
 */
function CostingEditable({ doc }: { doc: LegacyDoc }) {
  const [draft, setDraft] = useState<EditOption[] | null>(null);
  const [note, setNote] = useState('');
  const action = useAction();
  const excel = useExcelLink(doc.source_path, !!draft);
  const save = async () => {
    const options = draft!.map((o) => ({
      ...o,
      lines: o.lines.map(({ _src: _, ...l }) => l),
    }));
    const row = await api<{ id: string }>(`/migration/history/${doc.id}/revise`, {
      method: 'POST',
      body: JSON.stringify({ options, note: note || 'Costing edited' }),
    });
    // Same edit into the Excel workbook, so the quotation stays one in both places.
    if (excel.file && excel.account) {
      try {
        const layout = await api<{ tabs: LayoutTab[] }>(
          `/onedrive/costing-layout?path=${encodeURIComponent(doc.source_path)}`,
        );
        const res = await writeCostingToExcel(
          excel.file.microsoft!,
          excel.file,
          layout.tabs,
          (doc.data.options as Option[] | undefined) ?? [],
          draft as unknown as Option[],
        );
        if (res.skipped.length)
          toast(`Saved in the ERP. Not written to Excel: ${res.skipped.join('; ')}`, 'bad');
        else toast('Saved in the ERP and in the Excel workbook');
      } catch (e) {
        toast(
          `Saved in the ERP, but the Excel workbook was not updated: ${(e as Error).message}`,
          'bad',
        );
      }
    } else if (excel.file) {
      toast(
        'Saved in the ERP only. Sign in with Microsoft on this screen to also update the Excel workbook.',
        'bad',
      );
    }
    setDraft(null);
    go(`/legacy/${row.id}`);
  };
  if (!draft)
    return (
      <>
        <button
          onClick={() =>
            setDraft(
              structuredClone((doc.data.options as EditOption[] | undefined) ?? []).map((o) => ({
                ...o,
                // Remember each line's place in the workbook, to write the edit back there.
                lines: o.lines.map((l, i) => ({ ...l, _src: i })),
              })),
            )
          }
        >
          Edit costing
        </button>
        <CostingSheet data={doc.data} />
      </>
    );
  const set = (oi: number, li: number, k: string, v: unknown) =>
    setDraft(
      draft.map((o, i) =>
        i !== oi ? o : { ...o, lines: o.lines.map((l, j) => (j !== li ? l : { ...l, [k]: v })) },
      ),
    );
  const numIn = (oi: number, li: number, k: keyof CostingLine, pct = false) => {
    const v = draft[oi]!.lines[li]![k] as number | undefined;
    return (
      <input
        type="number"
        step="any"
        className="num"
        style={{ width: pct ? 64 : 96 }}
        value={v === undefined || v === null ? '' : pct ? Math.round(v * 100000) / 1000 : v}
        onChange={(e) => {
          const raw = e.target.value;
          set(oi, li, k, raw === '' ? null : pct ? Number(raw) / 100 : Number(raw));
        }}
      />
    );
  };
  return (
    <div className="costing-sheet">
      <p className="muted">
        Edit the inputs; prices, AED totals and margins are recalculated when you save (discounted
        cost ÷ (1 − margin), plus shipping, × the line currency&apos;s rate to AED). Each
        line&apos;s unit cost is in its currency; lines you don&apos;t change keep the figures from
        the workbook.
      </p>
      {draft.map((o, oi) => (
        <div key={oi}>
          <h4>{o.tab}</h4>
          <RatesEditor
            o={o}
            onChange={(patch) => setDraft(draft.map((x, i) => (i !== oi ? x : { ...x, ...patch })))}
          />
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th>Description</th>
                <th className="num">Qty</th>
                <th>Cur</th>
                <th className="num">Unit cost</th>
                <th className="num">Disc. %</th>
                <th className="num">Shipping %</th>
                <th className="num">Margin %</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {o.lines.map((l, li) =>
                l.discount_line ? null : (
                  <tr key={li}>
                    <td>
                      <input
                        value={l.model ?? ''}
                        onChange={(e) => set(oi, li, 'model', e.target.value)}
                      />
                    </td>
                    <td>
                      <input
                        value={l.description ?? ''}
                        onChange={(e) => set(oi, li, 'description', e.target.value)}
                      />
                    </td>
                    <td>{numIn(oi, li, 'quantity')}</td>
                    <td>
                      <select
                        value={lineCur(o, l)}
                        onChange={(e) =>
                          set(
                            oi,
                            li,
                            'cost_currency',
                            e.target.value === tabCur(o) ? null : e.target.value,
                          )
                        }
                      >
                        {[...new Set([lineCur(o, l), ...CURRENCIES])].map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </td>
                    <td>{numIn(oi, li, 'unit_cost')}</td>
                    <td>{numIn(oi, li, 'supplier_discount', true)}</td>
                    <td>{numIn(oi, li, 'shipping_pct', true)}</td>
                    <td>{numIn(oi, li, 'margin', true)}</td>
                    <td>
                      <button
                        className="link"
                        title="Remove line"
                        onClick={() =>
                          setDraft(
                            draft.map((x, i) =>
                              i !== oi ? x : { ...x, lines: x.lines.filter((_, j) => j !== li) },
                            ),
                          )
                        }
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
          <button
            className="link"
            onClick={() =>
              setDraft(
                draft.map((x, i) =>
                  i !== oi
                    ? x
                    : {
                        ...x,
                        lines: [
                          ...x.lines,
                          {
                            model: '',
                            quantity: 1,
                            unit_cost: 0,
                            supplier_discount: 0,
                            shipping_pct: x.lines.find((y) => y.shipping_pct)?.shipping_pct ?? 0,
                            margin: x.lines.find((y) => y.margin)?.margin ?? 0,
                          },
                        ],
                      },
                ),
              )
            }
          >
            + Add line
          </button>
        </div>
      ))}
      <div className="toolbar">
        <input
          className="grow"
          placeholder="What changed (optional)"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <button className="primary" disabled={action.busy} onClick={() => action.run(save)}>
          {excel.account ? 'Save costing in the ERP and Excel' : 'Save costing'}
        </button>
        <button onClick={() => setDraft(null)}>Cancel</button>
      </div>
      {excel.file?.microsoft && !excel.account && (
        <p className="muted">
          This costing is also the Excel workbook in OneDrive.{' '}
          <button className="link" onClick={() => void excel.signIn()}>
            Sign in with Microsoft
          </button>{' '}
          so that saving here updates the workbook too. Otherwise the next save in Excel replaces
          this edit.
        </p>
      )}
      {excel.account && (
        <p className="muted">
          Saving also writes the changes into the Excel workbook (as {excel.account}); Excel
          recalculates and the ERP follows its figures.
        </p>
      )}
      <ErrorText error={action.error} />
    </div>
  );
}

interface ExcelFile {
  drive_id: string;
  item_id: string;
  microsoft: MicrosoftApp | null;
}

/** The OneDrive workbook behind a document, and whether the person is signed in to edit it. */
function useExcelLink(path: string, active: boolean) {
  const [file, setFile] = useState<ExcelFile | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => {
    if (!active || !isSheet(path)) return;
    let live = true;
    api<ExcelFile>(`/onedrive/item?path=${encodeURIComponent(path)}`)
      .then(async (f) => {
        if (!live) return;
        setFile(f);
        if (f.microsoft) {
          const a = await signedInAccount(f.microsoft);
          if (live) setAccount(a?.username ?? null);
        }
      })
      .catch(() => undefined); // Not in OneDrive: the ERP edit stands alone.
    return () => {
      live = false;
    };
  }, [path, active]);
  return {
    file,
    account,
    signIn: async () => {
      if (!file?.microsoft) return;
      try {
        setAccount((await signIn(file.microsoft)).username);
      } catch (e) {
        toast((e as Error).message, 'bad');
      }
    },
  };
}

/** Mark a legacy document cancelled, or remove a wrong or duplicate one from the lists. */
function RecordActions({ d }: { d: LegacyDoc }) {
  const action = useAction();
  const run = (body: Record<string, unknown>, ask: string) => {
    const note = window.prompt(ask);
    if (note === null) return;
    void action.run(() => revise(d.id, { ...body, note: note || null }));
  };
  const cancellable = d.document_type !== 'costing_sheet';
  return (
    <div className="toolbar">
      {cancellable &&
        (d.data.cancelled === true ? (
          <button onClick={() => run({ cancelled: false }, 'Why is it no longer cancelled?')}>
            Not cancelled
          </button>
        ) : (
          <button onClick={() => run({ cancelled: true }, 'Why was it cancelled? (optional)')}>
            Mark cancelled
          </button>
        ))}
      {d.data.voided === true ? (
        <button onClick={() => run({ voided: false }, 'Why restore it?')}>Restore to lists</button>
      ) : (
        <button
          onClick={() =>
            run({ voided: true }, 'Remove this wrong or duplicate record from the lists? Reason:')
          }
        >
          Remove from lists
        </button>
      )}
      {d.document_type !== 'supplier_po' && <SetCustomer d={d} />}
      <button
        onClick={() => {
          const v = window.prompt(
            'Correct date (YYYY-MM-DD), as printed on the document:',
            d.document_date ?? '',
          );
          if (v && /^\d{4}-\d\d-\d\d$/.test(v) && v !== d.document_date)
            void action.run(() => revise(d.id, { date: v, note: 'Date corrected by hand' }));
        }}
      >
        Correct date
      </button>
      <ErrorText error={action.error} />
    </div>
  );
}

/** Link the document to the right customer (e.g. when its name was misread). */
function SetCustomer({ d }: { d: LegacyDoc }) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState('');
  const action = useAction();
  const list = useApi<{ id: string; code: string; name: string }[]>(open ? '/customers' : null);
  if (!open)
    return (
      <button onClick={() => setOpen(true)}>
        {d.customer_id ? 'Change customer' : 'Set customer'}
      </button>
    );
  return (
    <>
      <select value={id} onChange={(e) => setId(e.target.value)}>
        <option value="">Customer…</option>
        {(list.data ?? [])
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({c.code})
            </option>
          ))}
      </select>
      <button
        className="primary"
        disabled={!id || action.busy}
        onClick={() =>
          action.run(() => revise(d.id, { customerId: id, note: 'Customer set by hand' }))
        }
      >
        Save
      </button>
      <button onClick={() => setOpen(false)}>Cancel</button>
      <ErrorText error={action.error} />
    </>
  );
}

/** The tab's rates to AED: the USD rate from the sheet and any other currency used on its lines. */
function RatesEditor({
  o,
  onChange,
}: {
  o: EditOption;
  onChange: (patch: Partial<EditOption>) => void;
}) {
  const used = [
    ...new Set(o.lines.map((l) => lineCur(o, l)).filter((c) => c !== 'AED' && c !== 'USD')),
  ];
  return (
    <div className="toolbar">
      <label>
        1 USD ={' '}
        <input
          type="number"
          step="any"
          className="num"
          style={{ width: 90 }}
          value={o.usd_rate ?? ''}
          onChange={(e) =>
            onChange({ usd_rate: e.target.value === '' ? undefined : Number(e.target.value) })
          }
        />{' '}
        AED
      </label>
      {used.map((c) => (
        <label key={c}>
          1 {c} ={' '}
          <input
            type="number"
            step="any"
            className="num"
            style={{ width: 90 }}
            value={o.fx?.[c] ?? ''}
            onChange={(e) => {
              const fx = { ...(o.fx ?? {}) };
              if (e.target.value === '') delete fx[c];
              else fx[c] = Number(e.target.value);
              onChange({ fx });
            }}
          />{' '}
          AED
        </label>
      ))}
      {!o.usd_rate && <span className="muted">No USD rate: the tab is in AED.</span>}
    </div>
  );
}

interface ProjectFile {
  path: string;
  name: string;
  folder: string;
  kind: string;
  size: number;
  modified: string;
  legacy_id: string | null;
  legacy_number: string | null;
  web_url?: string | null;
}

const isWorkbook = (path: string) => /\.(xlsx|xlsm|xls)$/i.test(path);

const KIND_ORDER = [
  'Master sheet (costing)',
  'Quotation',
  'Customer PO',
  'Order acknowledgement',
  'Proforma invoice',
  'Invoice',
  'Delivery note',
  'Completion / handover',
  'Test report (SAT / FAT)',
  'Warranty',
  'Supplier PO',
  'Drawing',
  'Submittal / datasheet',
  'Tender / BOQ / RFP',
  'Email',
  'Spreadsheet',
  'Photo',
  'Video',
  'Other',
];
const size = (b: number) =>
  b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;

/**
 * Every file of the project in OneDrive, grouped by kind: the inquiry folder,
 * files named after the quote (delivery notes, completion certificates…) and
 * the archived POs and invoices. The master sheet comes first.
 */
export function ProjectFiles({ id, url }: { id?: string; url?: string }) {
  const { data, error, reload } = useApi<{
    number: string | null;
    folder: string | null;
    master_sheet: string | null;
    files: ProjectFile[];
  }>(url ?? `/migration/history/${id}/files`);
  useOneDriveChanges((e) => {
    if (e.kind === 'file' && data?.folder && e.path.startsWith(`${data.folder}/`)) void reload();
  });
  const [kind, setKind] = useState<string | null>(null);
  if (error) return <p className="muted">Project files: {error}</p>;
  if (!data) return null;
  const kinds = [...new Set(data.files.map((f) => f.kind))].sort(
    (a, b) => KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b),
  );
  const open = (f: ProjectFile) =>
    f.legacy_id
      ? `/migration/history/${f.legacy_id}/file`
      : `/migration/project-file?path=${encodeURIComponent(f.path)}`;
  const sheet = data.files.find((f) => f.path === data.master_sheet);
  const shown = data.files.filter((f) => !kind || f.kind === kind);
  return (
    <section className="card wide">
      <div className="card-head">
        <h3 className="grow">Project files · {data.files.length}</h3>
        <span className="muted">{data.folder ?? 'No inquiry folder found'}</span>
      </div>
      {sheet && (
        <p>
          <strong>Master sheet:</strong> {sheet.name}{' '}
          {sheet.web_url && <OpenInExcel webUrl={sheet.web_url} path={sheet.path} />}{' '}
          <OpenFile path={open(sheet)} />{' '}
          <span className="muted">updated {date(sheet.modified)}</span>
        </p>
      )}
      <div className="toolbar">
        <button className={kind ? '' : 'primary'} onClick={() => setKind(null)}>
          All
        </button>
        {kinds.map((k) => (
          <button key={k} className={kind === k ? 'primary' : ''} onClick={() => setKind(k)}>
            {k} · {data.files.filter((f) => f.kind === k).length}
          </button>
        ))}
      </div>
      <table>
        <thead>
          <tr>
            <th>Kind</th>
            <th>File</th>
            <th>Folder</th>
            <th>Modified</th>
            <th className="num">Size</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {shown.slice(0, 500).map((f) => (
            <tr key={f.path}>
              <td>
                <span className="tag">{f.kind}</span>
              </td>
              <td>{f.legacy_id ? <Link to={`/legacy/${f.legacy_id}`}>{f.name}</Link> : f.name}</td>
              <td className="muted">
                {data.folder && f.folder.startsWith(data.folder)
                  ? f.folder.slice(data.folder.length).replace(/^\//, '') || '·'
                  : f.folder}
              </td>
              <td>{date(f.modified)}</td>
              <td className="num">{size(f.size)}</td>
              <td>
                {isSheet(f.path) ? (
                  <a href={sheetHref(f.path)}>Open sheet</a>
                ) : (
                  <OpenFile path={open(f)} />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {shown.length > 500 && <p className="muted">Showing 500 of {shown.length}.</p>}
    </section>
  );
}

/** The inquiry (several integrators or options) this quote belongs to, if any. */
function InquiryLink({ number }: { number: string | null }) {
  const { data } = useApi<
    { id: string; number: string; title: string; status: string; bids: number }[]
  >(number ? `/tenders?search=${encodeURIComponent(number)}` : null);
  const t = data?.find(Boolean);
  if (!t) return null;
  return (
    <p>
      Part of inquiry <Link to={`/tenders/${t.id}`}>{t.number}</Link> · {t.title} · {t.bids} quotes
      · <Status value={t.status} />
    </p>
  );
}
