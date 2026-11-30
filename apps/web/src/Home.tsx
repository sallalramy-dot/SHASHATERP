import { useState, type ReactNode } from 'react';
import { t } from './i18n';
import { ErrorText, useApi } from './ui';
import { SalesHistoryCard } from './Legacy';

interface Kpi {
  value?: number;
  previous?: number;
  count?: number;
  weighted?: number;
  late?: number;
  breached?: number;
  overdue?: number;
}
interface Summary {
  currency: string;
  kpis: Partial<Record<KpiKey, Kpi>>;
  revenueByMonth?: { month: string; revenue: number }[];
  pipelineByStage?: { stage: string; count: number; value: number; weighted: number }[];
  receivablesAgeing?: Record<'current' | 'd30' | 'd60' | 'd90' | 'over90', number>;
  approvals?: {
    id: string;
    title: string;
    document_number: string | null;
    path: string;
    amount: string | null;
    currency: string | null;
    step_name: string;
    initiator_name: string;
    submitted_at: string;
  }[];
  approvalsTotal?: number;
  alerts: {
    kind: string;
    count?: number;
    level: 'bad' | 'warn' | 'info';
    title: string;
    detail: string;
    path: string;
  }[];
}

/** Alert wording in the user's language; the API's English text is the fallback. */
const ALERT_TEXT: Record<string, [string, string]> = {
  sod_blocking: ['Blocking duty conflicts: {n}', 'Users hold roles that should be split'],
  sod_review: ['Duty conflicts to review: {n}', 'Warnings or approved exceptions'],
  calibration_due: ['Instruments due for calibration: {n}', 'Within 7 days or overdue'],
  sla_breach: ['Service tickets past SLA: {n}', 'Response or resolution time missed'],
  po_late: ['Late purchase orders: {n}', 'Past the expected delivery date'],
};
function alertText(a: Summary['alerts'][number]) {
  const tpl = ALERT_TEXT[a.kind];
  return tpl ? { title: t(tpl[0], { n: a.count ?? 0 }), detail: t(tpl[1]) } : a;
}
type KpiKey =
  | 'revenueMonth'
  | 'pipeline'
  | 'backlog'
  | 'overdueReceivables'
  | 'quotesPending'
  | 'openPurchaseOrders'
  | 'payablesDue'
  | 'belowReorder'
  | 'openTickets'
  | 'openWorkOrders'
  | 'employees';

type View = 'executive' | 'operations' | 'finance' | 'sales';
const VIEWS: Record<View, { label: string; kpis: KpiKey[] }> = {
  executive: {
    label: 'Executive',
    kpis: [
      'revenueMonth',
      'pipeline',
      'backlog',
      'overdueReceivables',
      'quotesPending',
      'openPurchaseOrders',
    ],
  },
  operations: {
    label: 'Operations',
    kpis: [
      'backlog',
      'openPurchaseOrders',
      'belowReorder',
      'openWorkOrders',
      'openTickets',
      'employees',
    ],
  },
  finance: {
    label: 'Finance',
    kpis: ['revenueMonth', 'overdueReceivables', 'payablesDue', 'backlog', 'openPurchaseOrders'],
  },
  sales: { label: 'Sales', kpis: ['pipeline', 'quotesPending', 'backlog', 'revenueMonth'] },
};

const compact = (v: number) =>
  new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(v);
const full = (v: number | string | null | undefined) =>
  Number(v ?? 0).toLocaleString('en-US', { maximumFractionDigits: 0 });

function ago(iso: string) {
  const h = (Date.now() - new Date(iso).getTime()) / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} d`;
}

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? t('Good morning') : h < 18 ? t('Good afternoon') : t('Good evening');
}

export function Home({ can, companyName }: { can: (p: string) => boolean; companyName: string }) {
  const { data, error } = useApi<Summary>('/home/summary');
  const available = (v: View) => VIEWS[v].kpis.filter((k) => data?.kpis[k]);
  const offered = (Object.keys(VIEWS) as View[]).filter((v) => available(v).length >= 2);
  const [chosen, setChosen] = useState<View | null>(() => {
    try {
      return (localStorage.getItem('erp.homeView') as View | null) ?? null;
    } catch {
      return null;
    }
  });
  const view: View = chosen && offered.includes(chosen) ? chosen : (offered[0] ?? 'executive');
  const pick = (v: View) => {
    setChosen(v);
    try {
      localStorage.setItem('erp.homeView', v);
    } catch {
      /* ignore */
    }
  };
  const cur = data?.currency ?? 'AED';
  const k = data?.kpis ?? {};

  const tiles: Record<KpiKey, () => { label: string; value: string; sub: ReactNode; to: string }> =
    {
      revenueMonth: () => {
        const r = k.revenueMonth!;
        const change = r.previous ? ((r.value! - r.previous) / Math.abs(r.previous)) * 100 : null;
        return {
          label: t('Revenue this month'),
          value: `${cur} ${compact(r.value!)}`,
          sub:
            change === null ? (
              t('Invoiced, excluding VAT')
            ) : (
              <>
                <span className={change >= 0 ? 'up' : 'down'}>
                  {change >= 0 ? '+' : ''}
                  {change.toFixed(1)}%
                </span>{' '}
                {t('vs last month')}
              </>
            ),
          to: '/finance-reports',
        };
      },
      pipeline: () => ({
        label: t('Open pipeline'),
        value: `${cur} ${compact(k.pipeline!.value!)}`,
        sub: t('{value} weighted', { value: `${cur} ${compact(k.pipeline!.weighted!)}` }),
        to: '/pipeline',
      }),
      backlog: () => ({
        label: t('Order backlog'),
        value: `${cur} ${compact(k.backlog!.value!)}`,
        sub: t('{n} open sales orders', { n: k.backlog!.count! }),
        to: '/sales-orders',
      }),
      overdueReceivables: () => ({
        label: t('Overdue receivables'),
        value: `${cur} ${compact(k.overdueReceivables!.value!)}`,
        sub: k.overdueReceivables!.count ? (
          <span className="warn-text">
            {t('{n} invoices past due', { n: k.overdueReceivables!.count })}
          </span>
        ) : (
          t('{n} invoices past due', { n: 0 })
        ),
        to: '/invoices',
      }),
      quotesPending: () => ({
        label: t('Quotes awaiting approval'),
        value: String(k.quotesPending!.count),
        sub: `${cur} ${compact(k.quotesPending!.value!)}`,
        to: '/quotations',
      }),
      openPurchaseOrders: () => ({
        label: t('Open purchase orders'),
        value: String(k.openPurchaseOrders!.count),
        sub: k.openPurchaseOrders!.late ? (
          <span className="warn-text">{t('{n} late', { n: k.openPurchaseOrders!.late })}</span>
        ) : (
          `${cur} ${compact(k.openPurchaseOrders!.value!)}`
        ),
        to: '/purchase-orders',
      }),
      payablesDue: () => ({
        label: t('Payables due in 30 days'),
        value: `${cur} ${compact(k.payablesDue!.value!)}`,
        sub: t('{n} bills', { n: k.payablesDue!.count! }),
        to: '/bills',
      }),
      belowReorder: () => ({
        label: t('Below reorder level'),
        value: String(k.belowReorder!.count),
        sub: t('stock items'),
        to: '/stock',
      }),
      openTickets: () => ({
        label: t('Open service tickets'),
        value: String(k.openTickets!.count),
        sub: k.openTickets!.breached ? (
          <span className="warn-text">{t('{n} past SLA', { n: k.openTickets!.breached })}</span>
        ) : (
          t('All within SLA')
        ),
        to: '/service-tickets',
      }),
      openWorkOrders: () => ({
        label: t('Open work orders'),
        value: String(k.openWorkOrders!.count),
        sub: k.openWorkOrders!.overdue ? (
          <span className="warn-text">{t('{n} overdue', { n: k.openWorkOrders!.overdue })}</span>
        ) : (
          t('None overdue')
        ),
        to: '/work-orders',
      }),
      employees: () => ({
        label: t('Active employees'),
        value: String(k.employees!.count),
        sub: t('Including onboarding and notice'),
        to: '/employees',
      }),
    };

  const shown = data ? available(view) : [];
  const today = new Date().toLocaleDateString(
    document.documentElement.lang === 'ar' ? 'ar-AE' : 'en-GB',
    {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    },
  );

  return (
    <section>
      <div className="home-head">
        <div className="grow">
          <div className="muted">{today}</div>
          <h1>
            {greeting()}. {t('Here is {company} today.', { company: companyName || 'SHASHAT' })}
          </h1>
        </div>
        {offered.length > 1 && (
          <div className="segmented" role="group" aria-label={t('Home view')}>
            {offered.map((v) => (
              <button key={v} type="button" aria-pressed={v === view} onClick={() => pick(v)}>
                {t(VIEWS[v].label)}
              </button>
            ))}
          </div>
        )}
      </div>
      <ErrorText error={error} />

      {shown.length > 0 && (
        <div className="kpis">
          {shown.map((key) => {
            const tile = tiles[key]();
            return (
              <a key={key} className="kpi" href={`#${tile.to}`}>
                <div className="kpi-label">{tile.label}</div>
                <div className="kpi-value">{tile.value}</div>
                <div className="kpi-sub">{tile.sub}</div>
              </a>
            );
          })}
        </div>
      )}

      <div className="dash">
        {data?.revenueByMonth && <RevenueChart data={data.revenueByMonth} currency={cur} />}
        {data?.approvals && (
          <section className="card">
            <div className="card-head">
              <h3 className="grow">{t('Waiting for you')}</h3>
              {!!data.approvalsTotal && (
                <a href="#/inbox">{t('All {n}', { n: data.approvalsTotal })}</a>
              )}
            </div>
            {data.approvals.length === 0 ? (
              <p className="empty">{t('Nothing is waiting for you.')}</p>
            ) : (
              <ul className="queue">
                {data.approvals.map((a) => (
                  <li key={a.id}>
                    <div className="what">
                      <b>
                        {a.document_number && !a.title.includes(a.document_number)
                          ? `${a.document_number} · ${a.title}`
                          : a.title}
                      </b>
                      <small>
                        {a.amount ? `${a.currency ?? cur} ${full(a.amount)} · ` : ''}
                        {a.step_name} · {ago(a.submitted_at)}
                      </small>
                    </div>
                    <a className="soft-btn" href={`#${a.path}`}>
                      {t('Review')}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      <div className="dash">
        <SalesHistoryCard />
        {data?.pipelineByStage && <PipelineCard stages={data.pipelineByStage} currency={cur} />}
        {data?.receivablesAgeing && <AgeingCard ageing={data.receivablesAgeing} currency={cur} />}
        {(can('governance.read') || (data?.alerts.length ?? 0) > 0) && (
          <section className="card">
            <h3 style={{ marginBottom: 12 }}>{t('Controls needing attention')}</h3>
            {data && data.alerts.length === 0 ? (
              <p className="empty">{t('All controls are clear.')}</p>
            ) : (
              <div className="alerts">
                {data?.alerts.map((a, i) => {
                  const text = alertText(a);
                  return (
                    <a key={i} href={`#${a.path}`} className={a.level}>
                      <i />
                      <span>
                        <b>{text.title}</b>
                        <small>{text.detail}</small>
                      </span>
                    </a>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </section>
  );
}

function RevenueChart({
  data,
  currency,
}: {
  data: { month: string; revenue: number; legacy?: number }[];
  currency: string;
}) {
  const max = Math.max(1, ...data.map((d) => d.revenue));
  const step = niceStep(max / 3);
  const top = step * Math.ceil(max / step);
  const H = 170;
  const y = (v: number) => 20 + H - (Math.max(0, v) / top) * H;
  const label = (m: string) =>
    new Date(`${m}T00:00:00`).toLocaleDateString(
      document.documentElement.lang === 'ar' ? 'ar-AE' : 'en-GB',
      {
        month: 'short',
      },
    );
  const last = data.at(-1)!;
  return (
    <section className="card wide">
      <div className="card-head">
        <h3 className="grow">{t('Revenue by month')}</h3>
        <div className="legend-inline">
          <span>
            <i style={{ background: 'var(--chart-1)' }} />
            {t('Invoiced')}, {currency}
          </span>
        </div>
      </div>
      {data.every((d) => d.revenue === 0) ? (
        <p className="empty">{t('No data yet.')}</p>
      ) : (
        <svg
          className="chart"
          viewBox="0 0 640 230"
          role="img"
          aria-label={`${t('Revenue by month')}: ${data.map((d) => `${label(d.month)} ${compact(d.revenue)}`).join(', ')}`}
        >
          {[0, 1, 2, 3].map((i) => (
            <g key={i}>
              <line x1="48" x2="640" y1={y(step * i)} y2={y(step * i)} stroke="var(--chart-grid)" />
              <text x="0" y={y(step * i) + 4}>
                {compact(step * i)}
              </text>
            </g>
          ))}
          {data.map((d, i) => {
            const x = 70 + i * 96;
            return (
              <g key={d.month}>
                <rect
                  x={x}
                  y={y(d.revenue)}
                  width="52"
                  height={Math.max(0, 20 + H - y(d.revenue))}
                  rx="5"
                  fill="var(--chart-1)"
                  opacity={i === data.length - 1 ? 1 : 0.72}
                >
                  <title>
                    {`${label(d.month)}: ${currency} ${full(d.revenue)}`}
                    {d.legacy ? ` (${full(d.legacy)} ${t('from invoices before the ERP')})` : ''}
                  </title>
                </rect>
                <text
                  x={x + 26}
                  y="214"
                  textAnchor="middle"
                  style={
                    i === data.length - 1 ? { fontWeight: 700, fill: 'var(--text)' } : undefined
                  }
                >
                  {label(d.month)}
                </text>
              </g>
            );
          })}
          <text
            x={70 + (data.length - 1) * 96 + 26}
            y={y(last.revenue) - 8}
            textAnchor="middle"
            style={{ fontWeight: 700, fill: 'var(--text)' }}
          >
            {compact(last.revenue)}
          </text>
        </svg>
      )}
    </section>
  );
}

function niceStep(raw: number) {
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

const STAGE: Record<string, string> = {
  lead: 'Lead',
  qualified: 'Qualified',
  proposal: 'Proposal',
  negotiation: 'Negotiation',
  won: 'Won (90 days)',
};

function PipelineCard({
  stages,
  currency,
}: {
  stages: { stage: string; count: number; value: number }[];
  currency: string;
}) {
  const max = Math.max(1, ...stages.map((s) => s.value));
  return (
    <section className="card">
      <h3 style={{ marginBottom: 16 }}>{t('Pipeline by stage')}</h3>
      {stages.every((s) => s.count === 0) ? (
        <p className="empty">{t('No data yet.')}</p>
      ) : (
        <div className="bars">
          {stages.map((s) => (
            <a
              key={s.stage}
              className="bar-row"
              href="#/pipeline"
              style={{ color: 'inherit', textDecoration: 'none' }}
            >
              <div className="meta">
                <span>
                  {t(STAGE[s.stage] ?? s.stage)} <span className="muted">· {s.count}</span>
                </span>
                <b>
                  {currency} {compact(s.value)}
                </b>
              </div>
              <div className="bar-track">
                <div
                  className={`bar-fill${s.stage === 'won' ? ' won' : ''}`}
                  style={{ width: `${(s.value / max) * 100}%` }}
                />
              </div>
            </a>
          ))}
        </div>
      )}
    </section>
  );
}

function AgeingCard({
  ageing,
  currency,
}: {
  ageing: Record<'current' | 'd30' | 'd60' | 'd90' | 'over90', number>;
  currency: string;
}) {
  const parts = [
    { key: 'current', label: 'Current', color: 'var(--chart-1)' },
    { key: 'd30', label: '1–30 days', color: 'var(--chart-3)' },
    { key: 'd60', label: '31–60 days', color: 'var(--chart-4)' },
    { key: 'd90', label: '61–90 days', color: 'var(--chart-2)' },
    { key: 'over90', label: 'Over 90 days', color: 'var(--chart-5)' },
  ] as const;
  const total = parts.reduce((s, p) => s + ageing[p.key], 0);
  return (
    <section className="card">
      <h3>{t('Receivables ageing')}</h3>
      <div className="muted" style={{ margin: '4px 0 16px' }}>
        {t('{value} outstanding', { value: `${currency} ${compact(total)}` })}
      </div>
      {total === 0 ? (
        <p className="empty">{t('No data yet.')}</p>
      ) : (
        <>
          <div
            className="stack"
            role="img"
            aria-label={parts.map((p) => `${t(p.label)} ${compact(ageing[p.key])}`).join(', ')}
          >
            {parts
              .filter((p) => ageing[p.key] > 0)
              .map((p) => (
                <div
                  key={p.key}
                  style={{ flex: ageing[p.key], background: p.color }}
                  title={`${t(p.label)}: ${currency} ${full(ageing[p.key])}`}
                />
              ))}
          </div>
          <div className="legend">
            {parts.map((p) => (
              <span key={p.key}>
                <i style={{ background: p.color }} />
                {t(p.label)} · {compact(ageing[p.key])}
              </span>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
