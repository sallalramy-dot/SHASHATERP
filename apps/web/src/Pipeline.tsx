import { useState } from 'react';
import { RecordTimeline } from './Timeline';
import { api } from './api';
import { Activities, type Customer } from './Customers';
import { RecordFiles, RequirementsCard } from './Presales';
import { RecordWorkbooks } from './Workbook';
import { LeadsByYear } from './Leads';
import { Card, date, ErrorText, Field, go, Link, money, Status, useAction, useApi } from './ui';

const STAGES = ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'] as const;
const STAGE_LABEL: Record<string, string> = {
  lead: 'Lead',
  qualified: 'Qualified',
  proposal: 'Proposal',
  negotiation: 'Negotiation',
  won: 'Won',
  lost: 'Lost',
};

interface Opportunity {
  id: string;
  number: string;
  title: string;
  customer_id: string;
  customer_name: string;
  contact_id: string | null;
  stage: string;
  probability: number;
  estimated_value: string | null;
  expected_close_date: string | null;
  owner_name: string | null;
  project_reference: string | null;
  source: string | null;
  lost_reason: string | null;
  notes: string | null;
}
interface Summary {
  stage: string;
  count: number;
  value: string;
  weighted_value: string;
}

interface DealCard {
  id: string;
  deal_no: string;
  title: string;
  end_client: string | null;
  integrators: string;
  sales_stage: string;
  probability: number;
  value: number;
  currency: string;
  expires_on: string | null;
}
interface DealStageSummary {
  stage: string;
  count: number;
  value: number;
  weighted: number;
}
const DEAL_COLUMNS = ['new', 'presales', 'quoted', 'negotiation', 'on_hold', 'won'] as const;
const DEAL_COLUMN_LABEL: Record<string, string> = {
  new: 'New',
  presales: 'Presales',
  quoted: 'Quoted',
  negotiation: 'Negotiation',
  on_hold: 'On hold',
  won: 'Won (90 days)',
};

/**
 * The sales pipeline: one card per deal, however many quotes and bidders it
 * has, so a requirement quoted to three integrators counts once.
 */
export function Pipeline({
  canEdit,
  customerFilter,
}: {
  canEdit: boolean;
  customerFilter?: string;
}) {
  if (customerFilter) return <OpportunityBoard canEdit={canEdit} customerFilter={customerFilter} />;
  return <DealBoard canEdit={canEdit} />;
}

function DealBoard({ canEdit }: { canEdit: boolean }) {
  const list = useApi<DealCard[]>('/tenders?status=open');
  const summary = useApi<DealStageSummary[]>('/tenders/pipeline');
  const action = useAction();
  const move = (d: DealCard, stage: string) =>
    action.run(async () => {
      await api(`/tenders/${d.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ salesStage: stage }),
      });
      await Promise.all([list.reload(), summary.reload()]);
    });
  const open = summary.data?.filter((x) => x.stage !== 'won') ?? [];
  return (
    <section>
      <div className="toolbar">
        <h2>Sales pipeline</h2>
        <span className="muted">
          {open.reduce((a, x) => a + x.count, 0)} open deals ·{' '}
          {money(
            open.reduce((a, x) => a + x.value, 0),
            'AED',
          )}{' '}
          · weighted{' '}
          {money(
            open.reduce((a, x) => a + x.weighted, 0),
            'AED',
          )}
        </span>
        <span className="grow" />
        {canEdit && <Link to="/tenders">New deal</Link>}
      </div>
      <LeadsByYear />
      <ErrorText error={list.error ?? action.error} />
      <div className="board">
        {DEAL_COLUMNS.map((stage) => {
          const s = summary.data?.find((x) => x.stage === stage);
          const items = list.data?.filter((d) => d.sales_stage === stage) ?? [];
          return (
            <div key={stage} className={`column column-${stage}`}>
              <div className="column-head">
                <div className="column-title">
                  <strong>{DEAL_COLUMN_LABEL[stage]}</strong>
                  <span className="count">{s?.count ?? 0}</span>
                </div>
                <span className="column-value">{money(s?.value, 'AED')}</span>
                {stage !== 'won' && Number(s?.weighted ?? 0) > 0 && (
                  <span className="muted small">weighted {money(s?.weighted)}</span>
                )}
              </div>
              {stage === 'won' ? (
                <p className="column-empty">
                  <Link to="/tenders">See won deals</Link>
                </p>
              ) : (
                items.length === 0 && <p className="column-empty">No deals</p>
              )}
              {items.map((d) => (
                <div key={d.id} className="opp">
                  <a className="opp-title" href={`#/tenders/${d.id}`}>
                    {d.title}
                  </a>
                  <div className="muted">
                    Deal {d.deal_no}
                    {d.end_client ? ` · ${d.end_client}` : ''}
                  </div>
                  {d.integrators && <div className="muted small">{d.integrators}</div>}
                  <div className="opp-value">
                    <span>{money(d.value, d.currency)}</span>
                    <span className="prob" title="Chance of winning">
                      {d.probability}%
                    </span>
                  </div>
                  {d.expires_on && <div className="muted">Expires {date(d.expires_on)}</div>}
                  {canEdit && (
                    <select
                      value={d.sales_stage}
                      onChange={(e) => move(d, e.target.value)}
                      aria-label="Move to stage"
                    >
                      {DEAL_COLUMNS.filter((x) => x !== 'won').map((x) => (
                        <option key={x} value={x}>
                          {DEAL_COLUMN_LABEL[x]}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** A customer's own opportunities (opened from the customer page). */
function OpportunityBoard({
  canEdit,
  customerFilter,
}: {
  canEdit: boolean;
  customerFilter?: string;
}) {
  const list = useApi<Opportunity[]>(
    `/opportunities${customerFilter ? `?customerId=${customerFilter}` : ''}`,
  );
  const summary = useApi<Summary[]>('/opportunities/pipeline');
  const [creating, setCreating] = useState(false);
  const action = useAction();
  const move = (o: Opportunity, stage: string) =>
    action.run(async () => {
      let lostReason: string | null = null;
      if (stage === 'lost') {
        lostReason = window.prompt('Why was it lost?');
        if (!lostReason) return;
      }
      await api(`/opportunities/${o.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ stage, ...(lostReason && { lostReason }) }),
      });
      await Promise.all([list.reload(), summary.reload()]);
    });
  return (
    <section>
      <div className="toolbar">
        <h2>Sales pipeline</h2>
        {customerFilter && <Link to="/pipeline">Show all customers</Link>}
        <span className="grow" />
        {canEdit && <button onClick={() => setCreating(true)}>New opportunity</button>}
      </div>
      {!customerFilter && <LeadsByYear />}
      {creating && (
        <Card title="New opportunity">
          <OpportunityForm
            defaultCustomer={customerFilter}
            onSaved={(o) => go(`/opportunities/${o.id}`)}
            onCancel={() => setCreating(false)}
          />
        </Card>
      )}
      <ErrorText error={list.error ?? action.error} />
      <div className="board">
        {STAGES.map((stage) => {
          const s = summary.data?.find((x) => x.stage === stage);
          const items = list.data?.filter((o) => o.stage === stage) ?? [];
          return (
            <div key={stage} className={`column column-${stage}`}>
              <div className="column-head">
                <div className="column-title">
                  <strong>{STAGE_LABEL[stage]}</strong>
                  <span className="count">{s?.count ?? 0}</span>
                </div>
                <span className="column-value">{money(s?.value, 'AED')}</span>
                {stage !== 'won' && stage !== 'lost' && Number(s?.weighted_value ?? 0) > 0 && (
                  <span className="muted small">weighted {money(s?.weighted_value)}</span>
                )}
              </div>
              {items.length === 0 && <p className="column-empty">No opportunities</p>}
              {items.map((o) => (
                <div key={o.id} className="opp">
                  <a className="opp-title" href={`#/opportunities/${o.id}`}>
                    {o.title}
                  </a>
                  <div className="muted">
                    {o.customer_name} · {o.number}
                  </div>
                  <div className="opp-value">
                    <span>{money(o.estimated_value, 'AED')}</span>
                    <span className="prob" title="Probability">
                      {o.probability}%
                    </span>
                  </div>
                  {o.expected_close_date && (
                    <div className="muted">Close {date(o.expected_close_date)}</div>
                  )}
                  {canEdit && (
                    <select
                      value={o.stage}
                      onChange={(e) => move(o, e.target.value)}
                      aria-label="Move to stage"
                    >
                      {STAGES.map((x) => (
                        <option key={x} value={x}>
                          {STAGE_LABEL[x]}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function OpportunityForm({
  defaultCustomer,
  opportunity,
  onSaved,
  onCancel,
}: {
  defaultCustomer?: string;
  opportunity?: Opportunity;
  onSaved: (o: Opportunity) => void;
  onCancel: () => void;
}) {
  const customers = useApi<Customer[]>(opportunity ? null : '/customers');
  const [f, setF] = useState({
    customerId: opportunity?.customer_id ?? defaultCustomer ?? '',
    title: opportunity?.title ?? '',
    projectReference: opportunity?.project_reference ?? '',
    estimatedValue: opportunity?.estimated_value ? String(Number(opportunity.estimated_value)) : '',
    probability: opportunity ? String(opportunity.probability) : '',
    expectedCloseDate: opportunity?.expected_close_date ?? '',
    source: opportunity?.source ?? '',
    notes: opportunity?.notes ?? '',
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));
  const action = useAction();
  const nul = (v: string) => (v.trim() ? v.trim() : null);
  return (
    <div className="form">
      <div className="grid">
        {!opportunity && (
          <Field label="Customer">
            <select value={f.customerId} onChange={set('customerId')}>
              <option value="">Choose…</option>
              {customers.data?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label="Title" wide>
          <input value={f.title} onChange={set('title')} />
        </Field>
        <Field label="Project ID">
          <input
            value={f.projectReference}
            onChange={set('projectReference')}
            placeholder="e.g. SHA-26-012-ACME-IN"
          />
        </Field>
        <Field label="Estimated value (AED)">
          <input value={f.estimatedValue} onChange={set('estimatedValue')} inputMode="decimal" />
        </Field>
        {opportunity && (
          <Field label="Probability %">
            <input value={f.probability} onChange={set('probability')} inputMode="numeric" />
          </Field>
        )}
        <Field label="Expected close">
          <input type="date" value={f.expectedCloseDate} onChange={set('expectedCloseDate')} />
        </Field>
        <Field label="Source">
          <input
            value={f.source}
            onChange={set('source')}
            placeholder="Tender, referral, website…"
          />
        </Field>
        <Field label="Notes" wide>
          <textarea value={f.notes} onChange={set('notes')} rows={2} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.title.trim() || !f.customerId}
          onClick={() =>
            action.run(async () => {
              const body = {
                ...(!opportunity && { customerId: f.customerId }),
                title: f.title,
                projectReference: nul(f.projectReference),
                estimatedValue: nul(f.estimatedValue.replace(/,/g, '')),
                ...(opportunity && f.probability && { probability: Number(f.probability) }),
                expectedCloseDate: nul(f.expectedCloseDate),
                source: nul(f.source),
                notes: nul(f.notes),
              };
              const saved = opportunity
                ? await api<Opportunity>(`/opportunities/${opportunity.id}`, {
                    method: 'PATCH',
                    body: JSON.stringify(body),
                  })
                : await api<Opportunity>('/opportunities', {
                    method: 'POST',
                    body: JSON.stringify(body),
                  });
              onSaved(saved);
            })
          }
        >
          Save
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

export function OpportunityPage({
  id,
  canEdit,
  canQuote,
  canCreateQuote,
}: {
  id: string;
  canEdit: boolean;
  canQuote: boolean;
  canCreateQuote: boolean;
}) {
  const {
    data: o,
    error,
    reload,
  } = useApi<
    Opportunity & {
      activities: Parameters<typeof Activities>[0]['activities'];
      contact_name: string | null;
    }
  >(`/opportunities/${id}`);
  const quotes = useApi<
    {
      id: string;
      number: string;
      revision: number;
      status: string;
      project_name: string;
      max_grand_total: string;
    }[]
  >(canQuote ? `/quotations?opportunityId=${id}` : null);
  const [editing, setEditing] = useState(false);
  const action = useAction();
  if (!o) return <ErrorText error={error} />;
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/pipeline">← Pipeline</Link>
      </div>
      <div className="toolbar">
        <h2>
          {o.title} <span className="muted">{o.number}</span>
        </h2>
        <Status value={o.stage} />
        <span className="grow" />
        {canEdit && !editing && <button onClick={() => setEditing(true)}>Edit</button>}
        {canCreateQuote && o.stage !== 'won' && o.stage !== 'lost' && (
          <button
            className="primary"
            onClick={() =>
              action.run(async () => {
                const q = await api<{ id: string }>('/quotations', {
                  method: 'POST',
                  body: JSON.stringify({
                    customerId: o.customer_id,
                    contactId: o.contact_id,
                    opportunityId: o.id,
                    projectName: o.title,
                  }),
                });
                go(`/quotations/${q.id}`);
              })
            }
          >
            New quotation
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      {editing ? (
        <Card title="Edit opportunity">
          <OpportunityForm
            opportunity={o}
            onSaved={() => {
              setEditing(false);
              void reload();
            }}
            onCancel={() => setEditing(false)}
          />
        </Card>
      ) : (
        <Card>
          <dl className="facts">
            <dt>Customer</dt>
            <dd>
              <Link to={`/customers/${o.customer_id}`}>{o.customer_name}</Link>
              {o.contact_name && ` · ${o.contact_name}`}
            </dd>
            <dt>Project ID</dt>
            <dd>{o.project_reference ?? '–'}</dd>
            <dt>Value</dt>
            <dd>
              {money(o.estimated_value, 'AED')} · {o.probability}%
            </dd>
            <dt>Expected close</dt>
            <dd>{date(o.expected_close_date)}</dd>
            <dt>Owner</dt>
            <dd>{o.owner_name ?? '–'}</dd>
            <dt>Source</dt>
            <dd>{o.source ?? '–'}</dd>
            {o.lost_reason && (
              <>
                <dt>Lost because</dt>
                <dd>{o.lost_reason}</dd>
              </>
            )}
          </dl>
          {o.notes && <p className="muted pre">{o.notes}</p>}
        </Card>
      )}
      {canQuote && (
        <Card title="Quotations">
          <table>
            <tbody>
              {quotes.data?.map((q) => (
                <tr key={q.id} className="click" onClick={() => go(`/quotations/${q.id}`)}>
                  <td>
                    {q.number}
                    {q.revision ? ` Rev ${q.revision}` : ''}
                  </td>
                  <td>{q.project_name}</td>
                  <td>
                    <Status value={q.status} />
                  </td>
                  <td className="num">{money(q.max_grand_total, 'AED')}</td>
                </tr>
              ))}
              {quotes.data?.length === 0 && (
                <tr>
                  <td className="muted">No quotations yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </Card>
      )}
      <Activities
        customerId={o.customer_id}
        opportunityId={o.id}
        activities={o.activities}
        canEdit={canEdit}
        onChange={reload}
      />
      <RequirementsCard opportunityId={o.id} canEdit={canEdit} />
      <RecordFiles entityType="opportunity" entityId={o.id} />
      <RecordWorkbooks entityType="opportunity" entityId={o.id} canCreate={canEdit} />
      <RecordTimeline entityType="opportunity" entityId={id} />
    </section>
  );
}
