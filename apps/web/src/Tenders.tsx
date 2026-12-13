import { useState } from 'react';
import { api, can } from './api';
import { Activities } from './Customers';
import { OpenFile, ProjectFiles } from './Legacy';
import { RecordFiles, RequirementsCard } from './Presales';
import { date, ErrorText, go, Link, money, Status, useAction, useApi } from './ui';

type DealStage = 'new' | 'presales' | 'quoted' | 'negotiation' | 'on_hold';
export const DEAL_STAGE_LABEL: Record<DealStage, string> = {
  new: 'New',
  presales: 'Presales',
  quoted: 'Quoted',
  negotiation: 'Negotiation',
  on_hold: 'On hold',
};
const STAGE_CHANCE: Record<DealStage, number> = {
  new: 10,
  presales: 20,
  quoted: 40,
  negotiation: 60,
  on_hold: 10,
};
const LOST_REASON_LABEL: Record<string, string> = {
  price: 'Price',
  spec: 'Specification or technical',
  timing: 'Timing',
  integrator_lost: 'Our integrator lost',
  no_decision: 'No decision / project dropped',
  expired: 'Expired (no activity for a year)',
  no_bid: 'No bid (gate G1)',
  other: 'Other',
};

/** Stages that mean pre-sales work or quoting has started: they need a "bid" decision (G1). */
const BID_STAGES: string[] = ['presales', 'quoted', 'negotiation'];

/**
 * The PATCH body for moving a deal to `stage`. Taking an undecided deal past
 * New is the Sales Manager's bid decision (G1), so it asks why; null when the
 * person cancels.
 */
export function stageMove(stage: string, decided: boolean): Record<string, string> | null {
  if (decided || !BID_STAGES.includes(stage)) return { salesStage: stage };
  const bidReason = window.prompt(
    'Bid decision (gate G1): why does SHASHAT bid on this deal? (customer, fit, value, chance)',
  );
  return bidReason?.trim() ? { salesStage: stage, bidReason } : null;
}

interface TenderRow {
  id: string;
  number: string;
  deal_no: string;
  /** Project reference SHA-YY-DEAL. */
  deal_ref: string;
  sales_stage: DealStage;
  deal_type: 'project' | 'rental';
  lost_reason_code: string | null;
  bid_decision: 'bid' | 'no_bid' | null;
  expires_on: string | null;
  title: string;
  end_client: string | null;
  project_ref: string | null;
  status: string;
  needs_review: boolean;
  review_note: string | null;
  probability: number;
  winner: string | null;
  bids: number;
  integrators: string;
  integrator_count: number;
  budgetary?: number;
  first_bid: string | null;
  value: number;
  currency: string;
  weighted: number;
  stage: Stage;
  ordered: number;
  invoiced: number;
  received: number;
  outstanding: number;
  to_invoice: number;
  payment_recorded: boolean;
}

type Stage =
  'quoted' | 'ordered' | 'partly_invoiced' | 'invoiced' | 'part_paid' | 'paid' | 'cancelled';

const STAGE_LABEL: Record<Stage, string> = {
  quoted: 'Quoted',
  ordered: 'Ordered, not invoiced',
  partly_invoiced: 'Partly invoiced',
  invoiced: 'Invoiced, not paid',
  part_paid: 'Part paid',
  paid: 'Paid',
  cancelled: 'Order cancelled',
};

interface O2cDoc {
  id: string;
  type: 'customer_po' | 'customer_invoice';
  number: string;
  date: string | null;
  quote: string | null;
  party: string | null;
  net: number | null;
  total: number | null;
  amount_unread: boolean;
  currency: string;
  cancelled: boolean;
  po_reference: string | null;
  source_path: string;
  received?: number;
  live?: { type: 'sales_order' | 'customer_invoice'; id: string; number: string } | null;
}

interface O2c {
  quote_numbers: string[];
  orders: O2cDoc[];
  invoices: O2cDoc[];
  receipts: {
    id: string;
    invoice_numbers: string[];
    po_number: string | null;
    amount: number;
    currency: string;
    received_on: string | null;
    as_of: string | null;
    source_path: string | null;
    note: string | null;
  }[];
  ordered: number;
  invoiced_net: number;
  invoiced: number;
  received: number;
  outstanding: number;
  to_invoice: number;
  payment_recorded: boolean;
  ordered_quotes: string[];
  stage: Stage;
}

interface Coverage {
  inquiries: number;
  stages: Record<Stage, number>;
  with_order: number;
  with_invoice: number;
  invoiced_without_payment_record: number;
  ordered: number;
  invoiced: number;
  received: number;
  outstanding: number;
  to_invoice: number;
  receipts_unmatched?: {
    id: string;
    invoice_numbers: string[];
    po_number: string | null;
    amount: number;
    note: string | null;
  }[];
}

interface Bid {
  id: string;
  customer_id: string | null;
  customer_code: string | null;
  integrator_name: string;
  quote_number: string | null;
  legacy_quote_number: string | null;
  legacy_id: string | null;
  opportunity_id: string | null;
  opportunity_number: string | null;
  value: string | null;
  currency: string;
  bid_date: string | null;
  source_path: string | null;
  option_label: string | null;
  kind: 'bid' | 'budgetary';
  is_likely: boolean;
  details: Record<string, string | number | null>;
  outcome: 'open' | 'won' | 'lost' | 'not_chosen';
  outcome_reason: string | null;
  order_on_file: boolean;
}

interface DealQuote {
  id: string;
  number: string;
  revision: number;
  status: string;
  customer_id: string;
  customer_name: string;
  project_name: string;
  quote_date: string;
  approval_amount: string | null;
}

interface Tender extends Omit<TenderRow, 'bids' | 'integrators' | 'winner' | 'first_bid'> {
  deadline: string | null;
  expiry_extended_to: string | null;
  expiry_extension_reason: string | null;
  quotations: DealQuote[];
  notes: string | null;
  close_reason: string | null;
  master_sheet_path: string | null;
  /** The deal's folder in OneDrive (DOC-1). */
  folder_path: string | null;
  folder_web_url: string | null;
  winner_bid_id: string | null;
  bids: Bid[];
  order_to_cash: O2c;
  bid_decision_reason: string | null;
  bid_decided_by_name: string | null;
  bid_decided_at: string | null;
}

interface IntegratorRow {
  integrator: string;
  customer_id: string | null;
  customer_code: string | null;
  bids: number;
  won: number;
  lost: number;
  open: number;
  won_value: number;
  win_rate: number | null;
}

const OUTCOME_LABEL: Record<Bid['outcome'], string> = {
  open: 'open',
  won: 'won',
  lost: 'lost',
  not_chosen: 'not chosen',
};

/**
 * Deals: one Deal ID per requirement, quoted to one customer or to several
 * bidders, each with options. The pipeline counts a deal once: the winning
 * quote, else the option marked likely, else the lowest.
 */
export function Tenders() {
  const [status, setStatus] = useState<string>('open');
  const [review, setReview] = useState(false);
  const [search, setSearch] = useState('');
  const [stage, setStage] = useState<Stage | ''>('');
  const qs = new URLSearchParams();
  if (status) qs.set('status', status);
  if (stage) qs.set('stage', stage);
  if (review) qs.set('needsReview', 'true');
  if (search.trim()) qs.set('search', search.trim());
  const { data, error } = useApi<TenderRow[]>(`/tenders?${qs.toString()}`);
  const aed = (data ?? []).filter((r) => r.currency === 'AED');
  return (
    <section>
      <div className="toolbar">
        <h2 className="grow">Deals</h2>
        <NewTender />
      </div>
      <p className="muted">
        One Deal ID per requirement. Quotes under the deal go to one customer or to several bidders,
        each with options. Pipeline value counts a deal once: the winning quote, else the option
        marked likely, else the lowest; weighted by the deal&apos;s chance of winning.
      </p>
      <div className="toolbar">
        {['open', 'won', 'lost', 'cancelled', ''].map((s) => (
          <button key={s} className={status === s ? 'primary' : ''} onClick={() => setStatus(s)}>
            {s ? s[0]!.toUpperCase() + s.slice(1) : 'All'}
          </button>
        ))}
        <label>
          <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} />{' '}
          Needs review
        </label>
        <input
          className="grow"
          placeholder="Search Deal ID, title, client, bidder or quote…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <CoverageStrip stage={stage} onStage={setStage} />
      <ErrorText error={error} />
      {data && (
        <p className="muted">
          {data.length} deals · value{' '}
          {money(
            aed.reduce((s, r) => s + r.value, 0),
            'AED',
          )}{' '}
          · weighted{' '}
          {money(
            aed.reduce((s, r) => s + r.weighted, 0),
            'AED',
          )}
        </p>
      )}
      <table>
        <thead>
          <tr>
            <th>Deal</th>
            <th>Project / end client</th>
            <th>Bidders</th>
            <th>Status</th>
            <th className="num">Value</th>
            <th className="num">Weighted</th>
            <th>Order to cash</th>
          </tr>
        </thead>
        <tbody>
          {(data ?? []).map((r) => (
            <tr key={r.id} className="clickable" onClick={() => go(`/tenders/${r.id}`)}>
              <td>
                <strong>{r.deal_no}</strong>
                <div className="muted small">{r.deal_ref}</div>
                {r.status === 'open' && (
                  <div>
                    <span className="tag">{DEAL_STAGE_LABEL[r.sales_stage]}</span>
                  </div>
                )}
                <div className="muted">{r.project_ref}</div>
                {r.status === 'open' && r.expires_on && soon(r.expires_on) && (
                  <div className="flag">Expires {date(r.expires_on)}</div>
                )}
                {r.needs_review && <span className="tag">Needs review</span>}
              </td>
              <td>
                {r.title}
                <div className="muted">{r.end_client}</div>
              </td>
              <td>
                {r.integrator_count} · <span className="muted">{r.integrators}</span>
                {r.bids > r.integrator_count && (
                  <div className="muted">{r.bids} quotes incl. options</div>
                )}
                {!!r.budgetary && (
                  <div className="muted">{r.budgetary} budgetary to the end client</div>
                )}
              </td>
              <td>
                <Status value={r.status} />
                {r.winner && <div className="muted">won by {r.winner}</div>}
                {r.lost_reason_code && (
                  <div className="muted">{LOST_REASON_LABEL[r.lost_reason_code]}</div>
                )}
              </td>
              <td className="num">{money(r.value, r.currency)}</td>
              <td className="num">{money(r.weighted, r.currency)}</td>
              <td>
                {r.stage === 'quoted' ? (
                  <span className="muted">No order on file</span>
                ) : (
                  <>
                    <Status value={STAGE_LABEL[r.stage]} />
                    {r.ordered > 0 && <div className="muted">PO {money(r.ordered, 'AED')}</div>}
                    {r.invoiced > 0 && (
                      <div className="muted">
                        Invoiced {money(r.invoiced, 'AED')}
                        {r.payment_recorded
                          ? ` · received ${money(r.received, 'AED')}`
                          : ' · no payment record'}
                      </div>
                    )}
                    {r.invoiced > 0 && r.outstanding > 1 && (
                      <div>Outstanding {money(r.outstanding, 'AED')}</div>
                    )}
                    {r.to_invoice > 1 && (
                      <div className="muted">To invoice {money(r.to_invoice, 'AED')}</div>
                    )}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <IntegratorReport />
    </section>
  );
}

/** How far the inquiries are matched to orders, invoices and payments; click a stage to filter. */
function CoverageStrip({
  stage,
  onStage,
}: {
  stage: Stage | '';
  onStage: (s: Stage | '') => void;
}) {
  const { data, reload } = useApi<Coverage>('/tenders/coverage');
  const action = useAction();
  const [refs, setRefs] = useState<Record<string, string>>({});
  if (!data) return null;
  const file = (id: string) =>
    action.run(async () => {
      await api(`/tenders/receipts/${id}/link`, {
        method: 'POST',
        body: JSON.stringify({ projectRef: refs[id]!.trim() }),
      });
      await reload();
    });
  const unmatched = data.receipts_unmatched ?? [];
  return (
    <div className="card wide">
      <div className="card-head">
        <h3 className="grow">Order to cash</h3>
        <span className="muted">
          {data.inquiries} inquiries · {data.with_order} with a PO · {data.with_invoice} invoiced
        </span>
      </div>
      <div className="toolbar">
        <button className={stage === '' ? 'primary' : ''} onClick={() => onStage('')}>
          All stages
        </button>
        {(Object.keys(STAGE_LABEL) as Stage[]).map((k) => (
          <button key={k} className={stage === k ? 'primary' : ''} onClick={() => onStage(k)}>
            {STAGE_LABEL[k]} · {data.stages[k] ?? 0}
          </button>
        ))}
      </div>
      <p className="muted">
        Ordered {money(data.ordered, 'AED')} · invoiced {money(data.invoiced, 'AED')} incl. VAT ·
        received {money(data.received, 'AED')} · outstanding {money(data.outstanding, 'AED')} ·
        still to invoice {money(data.to_invoice, 'AED')} net.
        {data.invoiced_without_payment_record > 0 &&
          ` ${data.invoiced_without_payment_record} invoiced inquiries have no payment record yet: record what was received on the inquiry.`}
      </p>
      {unmatched.length > 0 && (
        <details>
          <summary>
            {unmatched.length} payments are not linked to an inquiry (
            {money(
              unmatched.reduce((n, r) => n + r.amount, 0),
              'AED',
            )}
            ): file each under its quotation
          </summary>
          <ErrorText error={action.error} />
          <table>
            <thead>
              <tr>
                <th>PO / invoices</th>
                <th>Received</th>
                <th>Note</th>
                <th>Quotation</th>
              </tr>
            </thead>
            <tbody>
              {unmatched.map((r) => (
                <tr key={r.id}>
                  <td>{[r.po_number, ...r.invoice_numbers].filter(Boolean).join(' · ')}</td>
                  <td>{money(r.amount, 'AED')}</td>
                  <td className="muted">{r.note}</td>
                  <td>
                    <input
                      placeholder="SHA-QT-25-552"
                      value={refs[r.id] ?? ''}
                      onChange={(e) => setRefs({ ...refs, [r.id]: e.target.value })}
                    />{' '}
                    <button
                      disabled={
                        action.busy || !/^SHA-QT-\d\d-\d{3,4}$/i.test(refs[r.id]?.trim() ?? '')
                      }
                      onClick={() => void file(r.id)}
                    >
                      File
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}

/** The customer POs, invoices and payments of one inquiry. */
function OrderToCash({
  o,
  canEdit,
  onChanged,
}: {
  o: O2c;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const action = useAction();
  const [f, setF] = useState({ invoice: '', amount: '', date: '', note: '' });
  const record = () =>
    action.run(async () => {
      await api('/tenders/receipts', {
        method: 'POST',
        body: JSON.stringify({
          invoiceNumbers: f.invoice ? [f.invoice] : [],
          poNumber: f.invoice ? null : (o.orders[0]?.number ?? null),
          projectRef: f.invoice || o.orders[0] ? null : (o.quote_numbers[0] ?? null),
          amount: Number(f.amount).toFixed(2),
          receivedOn: f.date || null,
          note: f.note || null,
        }),
      });
      setF({ invoice: '', amount: '', date: '', note: '' });
      onChanged();
    });
  const voidIt = (id: string) => {
    const reason = window.prompt('Why remove this payment?');
    if (reason)
      void action.run(async () => {
        await api(`/tenders/receipts/${id}/void`, {
          method: 'POST',
          body: JSON.stringify({ reason }),
        });
        onChanged();
      });
  };
  const doc = (d: O2cDoc) => (
    <tr key={d.id} className={d.cancelled ? 'muted' : ''}>
      <td>
        {d.live ? (
          <Link
            to={
              d.live.type === 'sales_order'
                ? `/sales-orders/${d.live.id}`
                : `/invoices/${d.live.id}`
            }
          >
            {d.number}
          </Link>
        ) : (
          <Link to={`/legacy/${d.id}`}>{d.number}</Link>
        )}
        {d.live?.type === 'sales_order' && d.live.number !== d.number && (
          <span className="tag">{d.live.number}</span>
        )}
        {d.cancelled && <span className="tag">Cancelled</span>}
        {d.amount_unread && (
          <span
            className="tag"
            title="The amounts read from the scan don't add up: open the document"
          >
            Amount unread
          </span>
        )}
        <div className="muted">
          {date(d.date)}
          {d.quote && ` · on ${d.quote}`}
          {d.po_reference && ` · PO ${d.po_reference}`}
        </div>
      </td>
      <td className="num">{money(d.net, d.currency)}</td>
      <td className="num">{money(d.total, d.currency)}</td>
      {d.type === 'customer_invoice' && (
        <td className="num">{o.payment_recorded ? money(d.received ?? 0, d.currency) : '–'}</td>
      )}
    </tr>
  );
  return (
    <section className="card wide">
      <div className="card-head">
        <h3 className="grow">Order to cash</h3>
        <Status value={STAGE_LABEL[o.stage]} />
      </div>
      <p className="muted">
        Quote numbers: {o.quote_numbers.join(', ') || '–'}
        {o.ordered_quotes.length > 0 && ` · ordered on ${o.ordered_quotes.join(', ')}`}
      </p>
      <dl className="facts">
        <dt>Ordered (net)</dt>
        <dd>{money(o.ordered, 'AED')}</dd>
        <dt>Invoiced</dt>
        <dd>
          {money(o.invoiced, 'AED')} <span className="muted">incl. VAT</span>
        </dd>
        <dt>Received</dt>
        <dd>
          {o.payment_recorded ? money(o.received, 'AED') : <span className="muted">No record</span>}
        </dd>
        <dt>Outstanding</dt>
        <dd>{o.invoiced > 0 ? money(o.outstanding, 'AED') : '–'}</dd>
        <dt>Still to invoice</dt>
        <dd>{o.to_invoice > 1 ? money(o.to_invoice, 'AED') : '–'}</dd>
      </dl>
      {o.orders.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Customer PO</th>
              <th className="num">Net</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>{o.orders.map(doc)}</tbody>
        </table>
      )}
      {o.invoices.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Invoice</th>
              <th className="num">Net</th>
              <th className="num">Total</th>
              <th className="num">Received</th>
            </tr>
          </thead>
          <tbody>{o.invoices.map(doc)}</tbody>
        </table>
      )}
      {!o.orders.length && !o.invoices.length && (
        <p className="muted">
          No customer PO or invoice is filed under this inquiry&apos;s quotes.
        </p>
      )}
      {o.receipts.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Payment received</th>
              <th>For</th>
              <th className="num">Amount</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {o.receipts.map((r) => (
              <tr key={r.id}>
                <td>
                  {r.received_on ? date(r.received_on) : r.as_of ? `by ${date(r.as_of)}` : '–'}
                  <div className="muted">
                    {r.source_path
                      ? `From ${r.source_path.split('/').pop()}`
                      : 'Entered in the ERP'}
                    {r.note && ` · ${r.note}`}
                  </div>
                </td>
                <td>{[...r.invoice_numbers, r.po_number].filter(Boolean).join(', ')}</td>
                <td className="num">{money(r.amount, r.currency)}</td>
                <td>
                  {canEdit && !r.id.includes(':') && (
                    <button className="link" onClick={() => voidIt(r.id)}>
                      ✕
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {canEdit &&
        !o.invoices.some((d) => d.live) &&
        (o.invoices.length > 0 || o.orders.length > 0) && (
          <div className="toolbar">
            <select value={f.invoice} onChange={(e) => setF({ ...f, invoice: e.target.value })}>
              <option value="">{o.orders.length ? 'Against the PO' : 'Against the inquiry'}</option>
              {o.invoices
                .filter((d) => !d.cancelled)
                .map((d) => (
                  <option key={d.id} value={d.number}>
                    {d.number}
                  </option>
                ))}
            </select>
            <input
              className="num"
              style={{ width: 130 }}
              placeholder="Amount received"
              value={f.amount}
              onChange={(e) => setF({ ...f, amount: e.target.value })}
            />
            <input
              type="date"
              value={f.date}
              onChange={(e) => setF({ ...f, date: e.target.value })}
            />
            <input
              className="grow"
              placeholder="Note (cheque, transfer…)"
              value={f.note}
              onChange={(e) => setF({ ...f, note: e.target.value })}
            />
            <button disabled={!(Number(f.amount) > 0) || action.busy} onClick={() => void record()}>
              Record payment
            </button>
          </div>
        )}
      <ErrorText error={action.error} />
    </section>
  );
}

/** Which integrators win the inquiries they are quoted on. */
function IntegratorReport() {
  const { data } = useApi<IntegratorRow[]>('/tenders/integrators');
  if (!data?.length) return null;
  return (
    <section className="card wide">
      <div className="card-head">
        <h3 className="grow">Integrators: who wins</h3>
        <span className="muted">Per inquiry (options count once)</span>
      </div>
      <table>
        <thead>
          <tr>
            <th>Integrator</th>
            <th className="num">Inquiries</th>
            <th className="num">Won</th>
            <th className="num">Lost</th>
            <th className="num">Open</th>
            <th className="num">Win rate</th>
            <th className="num">Won value</th>
          </tr>
        </thead>
        <tbody>
          {data.map((r) => (
            <tr key={`${r.customer_id ?? ''}${r.integrator}`}>
              <td>
                {r.customer_id ? (
                  <Link to={`/customers/${r.customer_id}`}>{r.integrator}</Link>
                ) : (
                  r.integrator
                )}
              </td>
              <td className="num">{r.bids}</td>
              <td className="num">{r.won}</td>
              <td className="num">{r.lost}</td>
              <td className="num">{r.open}</td>
              <td className="num">{r.win_rate === null ? '–' : `${r.win_rate}%`}</td>
              <td className="num">{money(r.won_value, 'AED')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function NewTender() {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ title: '', endClient: '', projectRef: '', deadline: '' });
  const action = useAction();
  if (!open)
    return (
      <button className="primary" onClick={() => setOpen(true)}>
        New deal
      </button>
    );
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <div className="toolbar">
      <input placeholder="Project / title" value={f.title} onChange={set('title')} />
      <input placeholder="End client" value={f.endClient} onChange={set('endClient')} />
      <input placeholder="Project ref" value={f.projectRef} onChange={set('projectRef')} />
      <input type="date" value={f.deadline} onChange={set('deadline')} />
      <button
        className="primary"
        disabled={!f.title.trim() || action.busy}
        onClick={() =>
          action.run(async () => {
            const t = await api<{ id: string }>('/tenders', {
              method: 'POST',
              body: JSON.stringify({
                title: f.title,
                endClient: f.endClient || null,
                projectRef: f.projectRef || null,
                deadline: f.deadline || null,
              }),
            });
            go(`/tenders/${t.id}`);
          })
        }
      >
        Create
      </button>
      <button onClick={() => setOpen(false)}>Cancel</button>
      <ErrorText error={action.error} />
    </div>
  );
}

const integratorKey = (b: Bid) =>
  b.customer_id ?? b.integrator_name.toLowerCase().replace(/[^a-z0-9؀-ۿ]/g, '');

/** One inquiry: its bids side by side, grouped by integrator with their options. */
export function TenderPage({ id, canEdit }: { id: string; canEdit: boolean }) {
  const [rev, setRev] = useState(0);
  const { data: t, error } = useApi<Tender>(`/tenders/${id}?r=${rev}`);
  const action = useAction();
  if (error) return <ErrorText error={error} />;
  if (!t) return null;
  const call = (path: string, body: object = {}, method = 'POST') =>
    action.run(async () => {
      await api(`/tenders/${id}${path}`, { method, body: JSON.stringify(body) });
      setRev((r) => r + 1);
    });
  const groups = new Map<string, Bid[]>();
  const budgetary = t.bids.filter((b) => b.kind === 'budgetary').length;
  for (const b of t.bids)
    groups.set(integratorKey(b), [...(groups.get(integratorKey(b)) ?? []), b]);
  const firstCustomer =
    t.quotations[0]?.customer_id ?? t.bids.find((b) => b.customer_id)?.customer_id ?? null;
  const terms = ['payment', 'validity', 'delivery', 'warranty', 'incoterms'].filter((k) =>
    t.bids.some((b) => b.details?.[k]),
  );
  return (
    <section>
      <div className="toolbar">
        <h2 className="grow">
          Deal {t.deal_no} · {t.title} <span className="muted">{t.deal_ref}</span>
        </h2>
        <Status value={t.status} />
        <button onClick={() => history.back()}>Back</button>
      </div>
      {t.needs_review && (
        <p className="flag">
          Needs review{t.review_note ? `: ${t.review_note}` : ''}.{' '}
          {canEdit && (
            <button className="link" onClick={() => call('', { needsReview: false }, 'PATCH')}>
              Confirm grouping
            </button>
          )}
        </p>
      )}
      <dl className="facts">
        <dt>End client</dt>
        <dd>{t.end_client ?? '–'}</dd>
        <dt>Project ref</dt>
        <dd>{t.project_ref ?? '–'}</dd>
        <dt>Deadline</dt>
        <dd>{date(t.deadline)}</dd>
        <dt>Pipeline value</dt>
        <dd>
          {money(t.value, t.currency)}{' '}
          <span className="muted">
            {t.status === 'won'
              ? '(winning quote)'
              : t.bids.some((b) => b.is_likely)
                ? '(option marked likely)'
                : '(lowest quote)'}
          </span>
        </dd>
        <dt>Stage</dt>
        <dd>
          {t.status !== 'open' ? (
            <Status value={t.status} />
          ) : canEdit ? (
            <select
              value={t.sales_stage}
              onChange={(e) => {
                const body = stageMove(e.target.value, t.bid_decision === 'bid');
                if (body) call('', body, 'PATCH');
              }}
            >
              {(Object.keys(DEAL_STAGE_LABEL) as DealStage[]).map((st) => (
                <option key={st} value={st}>
                  {DEAL_STAGE_LABEL[st]} ({STAGE_CHANCE[st]}%)
                </option>
              ))}
            </select>
          ) : (
            DEAL_STAGE_LABEL[t.sales_stage]
          )}
        </dd>
        {t.status === 'open' && t.expires_on && (
          <>
            <dt>Expires</dt>
            <dd>
              {date(t.expires_on)}{' '}
              <span className="muted">
                {t.expiry_extended_to
                  ? `(extended: ${t.expiry_extension_reason ?? ''})`
                  : '(1 year after the last activity, if no PO)'}
              </span>{' '}
              {canEdit && (
                <button
                  className="link"
                  onClick={() => {
                    const until = window.prompt('Keep the deal open until (YYYY-MM-DD)?');
                    if (!until) return;
                    const reason = window.prompt('Why does it run longer?');
                    if (reason) call('/extend', { until, reason });
                  }}
                >
                  Extend
                </button>
              )}
            </dd>
          </>
        )}
        <dt>Chance of winning</dt>
        <dd>
          {canEdit && t.status === 'open' ? (
            <select
              value={t.probability}
              onChange={(e) => call('', { probability: Number(e.target.value) }, 'PATCH')}
            >
              {[10, 20, 30, 40, 50, 60, 70, 80, 90].map((p) => (
                <option key={p} value={p}>
                  {p}%
                </option>
              ))}
            </select>
          ) : (
            `${t.probability}%`
          )}{' '}
          <span className="muted">
            weighted{' '}
            {money(
              (t.value * (t.status === 'open' ? t.probability : t.status === 'won' ? 100 : 0)) /
                100,
              t.currency,
            )}
          </span>
        </dd>
        {t.folder_path && (
          <>
            <dt>Deal folder</dt>
            <dd>
              {t.folder_web_url && (
                <a href={t.folder_web_url} target="_blank" rel="noopener noreferrer">
                  Open in OneDrive
                </a>
              )}{' '}
              <span className="muted">{t.folder_path}</span>
            </dd>
          </>
        )}
        {t.master_sheet_path && (
          <>
            <dt>Master sheet</dt>
            <dd>
              <OpenFile
                path={`/migration/project-file?path=${encodeURIComponent(t.master_sheet_path)}`}
              />{' '}
              <span className="muted">{t.master_sheet_path}</span>
            </dd>
          </>
        )}
        {t.bid_decision && (
          <>
            <dt>Bid decision</dt>
            <dd>
              {t.bid_decision === 'bid' ? 'Bid' : 'No bid'}
              {t.bid_decision_reason && ` · ${t.bid_decision_reason}`}{' '}
              <span className="muted">
                {t.bid_decided_by_name
                  ? `(${t.bid_decided_by_name}, ${date(t.bid_decided_at)})`
                  : '(recorded before the bid/no-bid gate)'}
              </span>
            </dd>
          </>
        )}
        {t.close_reason && (
          <>
            <dt>Closed</dt>
            <dd>{t.close_reason}</dd>
          </>
        )}
      </dl>
      {t.status === 'open' && !t.bid_decision && (
        <BidDecision onDecide={(decision, reason) => call('/bid-decision', { decision, reason })} />
      )}
      <DealQuotes t={t} canEdit={canEdit} />
      <RequirementsCard dealId={t.id} canEdit={canEdit} />
      <RecordFiles entityType="tender" entityId={t.id} />
      <h3>
        Bids · {groups.size} bidder{groups.size === 1 ? '' : 's'} · {t.bids.length} quote
        {t.bids.length === 1 ? '' : 's'}
      </h3>
      {budgetary > 0 && (
        <p className="muted">
          Budgetary quotes went to the end client before the job went to a contractor or integrator.
          They stay on the inquiry for reference and don&apos;t count in the pipeline value or in
          win and loss.
        </p>
      )}
      <div
        className="bid-grid"
        style={{
          display: 'grid',
          gap: 12,
          gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
        }}
      >
        {[...groups.values()].map((bs) => (
          <div key={integratorKey(bs[0]!)} className="card">
            <h4>
              {bs[0]!.customer_id ? (
                <Link to={`/customers/${bs[0]!.customer_id}`}>{bs[0]!.integrator_name}</Link>
              ) : (
                bs[0]!.integrator_name
              )}{' '}
              {bs[0]!.customer_code && <span className="muted">{bs[0]!.customer_code}</span>}
            </h4>
            <table>
              <tbody>
                {bs.map((b) => (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.option_label ? `Option ${b.option_label}` : 'Quote'}</strong>
                      {b.kind === 'budgetary' && <span className="tag">Budgetary</span>}
                      {b.is_likely && <span className="tag">Likely</span>}
                      <div className="muted">
                        {b.legacy_id ? (
                          <Link to={`/legacy/${b.legacy_id}`}>{b.quote_number}</Link>
                        ) : (
                          b.quote_number
                        )}
                        {b.opportunity_id && (
                          <>
                            {' '}
                            ·{' '}
                            <Link to={`/opportunities/${b.opportunity_id}`}>
                              {b.opportunity_number}
                            </Link>
                          </>
                        )}
                        {b.bid_date && ` · ${date(b.bid_date)}`}
                      </div>
                      {terms.map((k) =>
                        b.details?.[k] ? (
                          <div key={k} className="muted">
                            {k[0]!.toUpperCase() + k.slice(1)}: {String(b.details[k])}
                          </div>
                        ) : null,
                      )}
                      {b.order_on_file && <div className="muted">PO or invoice on file</div>}
                      {b.outcome_reason && <div className="muted">{b.outcome_reason}</div>}
                    </td>
                    <td className="num">
                      {money(b.value, b.currency)}
                      {b.kind === 'budgetary' ? (
                        <div className="muted">Not in pipeline</div>
                      ) : (
                        <div>
                          <Status value={OUTCOME_LABEL[b.outcome]} />
                        </div>
                      )}
                      {canEdit && t.status === 'open' && (
                        <div>
                          {b.kind !== 'budgetary' && (
                            <button
                              className="link"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `Award to ${b.integrator_name}${b.option_label ? `, option ${b.option_label}` : ''}? Their other options close as not chosen and other integrators as lost.`,
                                  )
                                )
                                  call('/award', { bidId: b.id });
                              }}
                            >
                              Won
                            </button>
                          )}{' '}
                          {!b.is_likely && b.kind !== 'budgetary' && (
                            <button className="link" onClick={() => call(`/bids/${b.id}/likely`)}>
                              Likely
                            </button>
                          )}{' '}
                          <button
                            className="link"
                            title={
                              b.kind === 'budgetary'
                                ? 'Count this quote as a real bid'
                                : 'A budget price to the end client: keep it out of the pipeline'
                            }
                            onClick={() =>
                              call(`/bids/${b.id}/kind`, {
                                kind: b.kind === 'budgetary' ? 'bid' : 'budgetary',
                              })
                            }
                          >
                            {b.kind === 'budgetary' ? 'Bid' : 'Budgetary'}
                          </button>{' '}
                          <button
                            className="link"
                            title="Remove this quote from the inquiry"
                            onClick={() => call(`/bids/${b.id}`, {}, 'DELETE')}
                          >
                            ✕
                          </button>
                        </div>
                      )}
                      {b.source_path && (
                        <OpenFile
                          path={`/migration/project-file?path=${encodeURIComponent(b.source_path)}`}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
      {canEdit && t.status === 'open' && <AddBid onAdd={(b) => call('/bids', b)} />}
      <OrderToCash o={t.order_to_cash} canEdit={canEdit} onChanged={() => setRev((r) => r + 1)} />
      {t.order_to_cash.quote_numbers[0] && (
        <section className="card wide">
          <h3>Project files</h3>
          <ProjectFiles
            url={`/migration/inquiry-files?number=${encodeURIComponent(t.order_to_cash.quote_numbers[0])}`}
          />
        </section>
      )}
      {firstCustomer && (
        <DealActivities dealId={t.id} customerId={firstCustomer} canEdit={canEdit} />
      )}
      {canEdit && (
        <div className="toolbar">
          {t.status === 'open' ? (
            <>
              <LoseDeal
                onLose={(reasonCode, reason) =>
                  call('/close', { outcome: 'lost', reasonCode, reason })
                }
              />
              <button
                onClick={() => {
                  const reason = window.prompt('Why was it cancelled?');
                  if (reason) call('/close', { outcome: 'cancelled', reason });
                }}
              >
                Cancelled
              </button>
            </>
          ) : (
            <button onClick={() => call('/reopen')}>Reopen</button>
          )}
        </div>
      )}
      <ErrorText error={action.error} />
    </section>
  );
}

/** Gate G1 on a new deal: the Sales Manager decides bid or no-bid, with the reason. */
function BidDecision({ onDecide }: { onDecide: (d: 'bid' | 'no_bid', reason: string) => void }) {
  const [reason, setReason] = useState('');
  if (!can('crm.deals.decide_bid'))
    return (
      <p className="flag">
        Waiting for the Sales Manager&apos;s bid/no-bid decision (gate G1). Quotes under this deal
        cannot go for approval until it is a bid.
      </p>
    );
  const ok = reason.trim().length >= 3;
  return (
    <section className="card wide">
      <h3>Bid or no bid? (gate G1)</h3>
      <p className="muted">
        Decide before pre-sales work starts. A bid moves the deal to Pre-sales; a no-bid closes it
        as lost. The reason is kept on the deal.
      </p>
      <div className="toolbar">
        <input
          className="grow"
          placeholder="Why: customer, fit with our products, value, chance of winning"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <button className="primary" disabled={!ok} onClick={() => onDecide('bid', reason)}>
          Bid
        </button>
        <button disabled={!ok} onClick={() => onDecide('no_bid', reason)}>
          No bid
        </button>
      </div>
    </section>
  );
}

/** Expires within 30 days. */
function soon(day: string) {
  return new Date(`${day}T00:00:00`).getTime() - Date.now() < 30 * 86400000;
}

/** The ERP quotations under the deal, and a button to quote again under it. */
function DealQuotes({ t, canEdit }: { t: Tender; canEdit: boolean }) {
  const customers = useApi<{ id: string; name: string }[]>(
    canEdit ? '/customers?status=active' : null,
  );
  const [customerId, setCustomerId] = useState('');
  const action = useAction();
  return (
    <section className="card wide">
      <h3>Quotations under this deal</h3>
      {t.quotations.length === 0 ? (
        <p className="muted">No ERP quotations yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Quote</th>
              <th>To</th>
              <th>Date</th>
              <th>Status</th>
              <th className="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {t.quotations.map((q) => (
              <tr key={q.id} className="clickable" onClick={() => go(`/quotations/${q.id}`)}>
                <td>
                  <strong>{q.number}</strong>
                  {q.revision > 0 && <span className="muted"> R{q.revision}</span>}
                </td>
                <td>{q.customer_name}</td>
                <td>{date(q.quote_date)}</td>
                <td>
                  <Status value={q.status} />
                </td>
                <td className="num">{money(q.approval_amount, 'AED')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {canEdit && t.status === 'open' && (
        <div className="toolbar">
          <select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">Quote to customer or bidder…</option>
            {customers.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <button
            className="primary"
            disabled={!customerId || action.busy}
            onClick={() =>
              action.run(async () => {
                const q = await api<{ id: string }>('/quotations', {
                  method: 'POST',
                  body: JSON.stringify({ customerId, tenderId: t.id, projectName: t.title }),
                });
                go(`/quotations/${q.id}`);
              })
            }
          >
            New quotation
          </button>
          <ErrorText error={action.error} />
        </div>
      )}
    </section>
  );
}

function DealActivities({
  dealId,
  customerId,
  canEdit,
}: {
  dealId: string;
  customerId: string;
  canEdit: boolean;
}) {
  const list = useApi<Parameters<typeof Activities>[0]['activities']>(
    `/activities?tenderId=${dealId}`,
  );
  return (
    <Activities
      customerId={customerId}
      tenderId={dealId}
      activities={list.data ?? []}
      canEdit={canEdit}
      onChange={() => list.reload()}
    />
  );
}

/** Mark a deal lost: the reason comes from a fixed list, so losses can be analysed. */
function LoseDeal({ onLose }: { onLose: (code: string, note: string) => void }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [note, setNote] = useState('');
  if (!open) return <button onClick={() => setOpen(true)}>Lost</button>;
  return (
    <span className="toolbar">
      <select value={code} onChange={(e) => setCode(e.target.value)}>
        <option value="">Why was it lost?</option>
        {Object.entries(LOST_REASON_LABEL).map(([k, v]) => (
          <option key={k} value={k}>
            {v}
          </option>
        ))}
      </select>
      <input
        placeholder="Details (optional)"
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <button className="primary" disabled={!code} onClick={() => onLose(code, note)}>
        Mark lost
      </button>
      <button onClick={() => setOpen(false)}>Cancel</button>
    </span>
  );
}

function AddBid({ onAdd }: { onAdd: (b: Record<string, unknown>) => void }) {
  const [f, setF] = useState({
    customerId: '',
    integratorName: '',
    quoteNumber: '',
    option: '',
    value: '',
    currency: 'AED',
    kind: 'bid',
  });
  const customers = useApi<{ id: string; code: string; name: string }[]>('/customers');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <div className="toolbar">
      <select value={f.customerId} onChange={set('customerId')}>
        <option value="">Integrator (customer)…</option>
        {(customers.data ?? [])
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({c.code})
            </option>
          ))}
      </select>
      {!f.customerId && (
        <input
          placeholder="or integrator name"
          value={f.integratorName}
          onChange={set('integratorName')}
        />
      )}
      <input
        placeholder="Quote no. (e.g. SHA-QT-26-701)"
        value={f.quoteNumber}
        onChange={set('quoteNumber')}
      />
      <input placeholder="Option" style={{ width: 70 }} value={f.option} onChange={set('option')} />
      <input
        placeholder="Value"
        className="num"
        style={{ width: 120 }}
        value={f.value}
        onChange={set('value')}
      />
      <select value={f.currency} onChange={set('currency')}>
        {['AED', 'USD', 'EUR'].map((c) => (
          <option key={c}>{c}</option>
        ))}
      </select>
      <select
        value={f.kind}
        onChange={set('kind')}
        title="Budgetary: a budget price to the end client"
      >
        <option value="bid">Bid</option>
        <option value="budgetary">Budgetary</option>
      </select>
      <button
        disabled={!f.customerId && !f.integratorName.trim()}
        onClick={() => {
          onAdd({
            customerId: f.customerId || null,
            integratorName: f.customerId ? null : f.integratorName,
            quoteNumber: f.quoteNumber || null,
            optionLabel: f.option || null,
            value: f.value ? Number(f.value).toFixed(2) : null,
            currency: f.currency,
            kind: f.kind,
          });
          setF({ ...f, option: '', value: '' });
        }}
      >
        Add quote
      </button>
    </div>
  );
}
