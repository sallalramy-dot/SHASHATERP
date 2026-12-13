import { RecordTimeline } from './Timeline';
import { api } from './api';
import { Activities } from './Customers';
import { RecordFiles, RequirementsCard } from './Presales';
import { RecordWorkbooks } from './Workbook';
import { LeadsByYear } from './Leads';
import { stageMove } from './Tenders';
import { Card, date, ErrorText, go, Link, money, Status, useAction, useApi } from './ui';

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
  bid_decision: 'bid' | 'no_bid' | null;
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
  if (customerFilter) return <OpportunityBoard customerFilter={customerFilter} />;
  return <DealBoard canEdit={canEdit} />;
}

function DealBoard({ canEdit }: { canEdit: boolean }) {
  const list = useApi<DealCard[]>('/tenders?status=open');
  const summary = useApi<DealStageSummary[]>('/tenders/pipeline');
  const action = useAction();
  const move = (d: DealCard, stage: string) =>
    action.run(async () => {
      const body = stageMove(stage, d.bid_decision === 'bid');
      if (!body) return;
      await api(`/tenders/${d.id}`, { method: 'PATCH', body: JSON.stringify(body) });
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
                  {!d.bid_decision && (
                    <div className="muted small" title="The Sales Manager decides (gate G1)">
                      Bid decision needed
                    </div>
                  )}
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

/** A customer's opportunities from before deals took over: read-only history (CRM-3). */
function OpportunityBoard({ customerFilter }: { customerFilter?: string }) {
  const list = useApi<Opportunity[]>(
    `/opportunities${customerFilter ? `?customerId=${customerFilter}` : ''}`,
  );
  const summary = useApi<Summary[]>('/opportunities/pipeline');
  return (
    <section>
      <div className="toolbar">
        <h2>Opportunities (history)</h2>
        {customerFilter && <Link to="/pipeline">Deal pipeline</Link>}
      </div>
      <p className="muted">
        Opportunities are kept as read-only history. New work starts as a deal, under Sales › Deals.
      </p>
      <ErrorText error={list.error} />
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
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** An opportunity from before deals took over: read-only history (CRM-3). */
export function OpportunityPage({ id, canQuote }: { id: string; canQuote: boolean }) {
  const { data: o, error } = useApi<
    Opportunity & {
      activities: Parameters<typeof Activities>[0]['activities'];
      contact_name: string | null;
      deal: { id: string; deal_no: string; title: string; status: string } | null;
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
      </div>
      <p className="flag">
        Opportunities are kept as read-only history.{' '}
        {o.deal ? (
          <>
            Work on this requirement goes on in{' '}
            <Link to={`/tenders/${o.deal.id}`}>
              deal {o.deal.deal_no} · {o.deal.title}
            </Link>
            .
          </>
        ) : (
          'New work starts as a deal, under Sales › Deals.'
        )}
      </p>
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
                  <td className="muted">No quotations.</td>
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
        canEdit={false}
        onChange={() => undefined}
      />
      <RequirementsCard opportunityId={o.id} canEdit={false} />
      <RecordFiles entityType="opportunity" entityId={o.id} />
      <RecordWorkbooks entityType="opportunity" entityId={o.id} canCreate={false} />
      <RecordTimeline entityType="opportunity" entityId={id} />
    </section>
  );
}
