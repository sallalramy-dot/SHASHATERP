import { useState } from 'react';
import { api } from './api';
import { OpenFile } from './Legacy';
import { date, ErrorText, go, Link, money, Status, useAction, useApi } from './ui';

interface TenderRow {
  id: string;
  number: string;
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

interface Tender extends Omit<TenderRow, 'bids' | 'integrators' | 'winner' | 'first_bid'> {
  deadline: string | null;
  notes: string | null;
  close_reason: string | null;
  master_sheet_path: string | null;
  winner_bid_id: string | null;
  bids: Bid[];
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
 * Inquiries: one project quoted to one or several integrators, each with
 * options. The pipeline counts an inquiry once: the winning value, else the
 * option marked likely, else the highest.
 */
export function Tenders() {
  const [status, setStatus] = useState<string>('open');
  const [review, setReview] = useState(false);
  const [search, setSearch] = useState('');
  const qs = new URLSearchParams();
  if (status) qs.set('status', status);
  if (review) qs.set('needsReview', 'true');
  if (search.trim()) qs.set('search', search.trim());
  const { data, error } = useApi<TenderRow[]>(`/tenders?${qs.toString()}`);
  const aed = (data ?? []).filter((r) => r.currency === 'AED');
  return (
    <section>
      <div className="toolbar">
        <h2 className="grow">Inquiries &amp; tenders</h2>
        <NewTender />
      </div>
      <p className="muted">
        One inquiry per project. Each integrator&apos;s quote is a bid, and each bid can have
        options. Pipeline value counts an inquiry once: the winning quote, else the option marked
        likely, else the highest; weighted by the inquiry&apos;s probability.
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
          placeholder="Search number, title, client, integrator or quote…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <ErrorText error={error} />
      {data && (
        <p className="muted">
          {data.length} inquiries · value{' '}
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
            <th>Inquiry</th>
            <th>Project / end client</th>
            <th>Integrators</th>
            <th>Status</th>
            <th className="num">Value</th>
            <th className="num">Weighted</th>
          </tr>
        </thead>
        <tbody>
          {(data ?? []).map((r) => (
            <tr key={r.id} className="clickable" onClick={() => go(`/tenders/${r.id}`)}>
              <td>
                <strong>{r.number}</strong>
                <div className="muted">{r.project_ref}</div>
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
              </td>
              <td className="num">{money(r.value, r.currency)}</td>
              <td className="num">{money(r.weighted, r.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <IntegratorReport />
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
        New inquiry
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
  const terms = ['payment', 'validity', 'delivery', 'warranty', 'incoterms'].filter((k) =>
    t.bids.some((b) => b.details?.[k]),
  );
  return (
    <section>
      <div className="toolbar">
        <h2 className="grow">
          {t.number} · {t.title}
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
                : '(highest quote)'}
          </span>
        </dd>
        <dt>Probability</dt>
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
        {t.close_reason && (
          <>
            <dt>Closed</dt>
            <dd>{t.close_reason}</dd>
          </>
        )}
      </dl>
      <h3>
        Bids · {groups.size} integrator{groups.size === 1 ? '' : 's'} · {t.bids.length} quote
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
      {canEdit && (
        <div className="toolbar">
          {t.status === 'open' ? (
            <>
              <button
                onClick={() => {
                  const reason = window.prompt('Why was the inquiry lost (no bid won)?');
                  if (reason) call('/close', { outcome: 'lost', reason });
                }}
              >
                Lost (no bid won)
              </button>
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
