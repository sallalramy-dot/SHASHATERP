import { useState } from 'react';
import { RecordTimeline } from './Timeline';
import { api, can } from './api';
import { ask } from './feedback';
import { RecordFiles } from './Presales';
import { RecordWorkbooks } from './Workbook';
import {
  ApprovalCard,
  type ApprovalSummary,
  Card,
  date,
  ErrorText,
  Field,
  go,
  labelOf,
  Link,
  money,
  pct,
  plain,
  post,
  Status,
  useAction,
  useApi,
  useProducts,
} from './ui';
import { LegacyHistory } from './Legacy';

interface ProjectRow {
  id: string;
  code: string;
  name: string;
  status: string;
  customer_name: string | null;
  project_manager_name: string | null;
  sales_order_number: string | null;
  start_date: string | null;
  end_date: string | null;
  contract_value: string;
  budget_cost?: string | null;
  approved_budget_cost?: string | null;
}
interface Wbs {
  id: string;
  code: string;
  name: string;
  parent_id: string | null;
  category: string;
  budget_cost: string | null;
  approved_budget_cost: string | null;
}
interface Milestone {
  id: string;
  name: string;
  wbs_id: string | null;
  wbs_code: string | null;
  due_date: string | null;
  billing_pct: string | null;
  amount: string | null;
  billing_amount: string;
  status: string;
  achieved_at: string | null;
  invoice_id: string | null;
  invoice_number: string | null;
  invoice_status: string | null;
  notes: string | null;
  stage: number | null;
  proof_document_id: string | null;
  proof_file_name: string | null;
  proof_goods_issue_id: string | null;
  proof_delivery_note: string | null;
  proof_kind: ProofKind | null;
}
type ProofKind =
  | 'contract'
  | 'drawing'
  | 'delivery'
  | 'tc_certificate'
  | 'handover_certificate'
  | 'dlp_certificate'
  | 'any';
/** What proves a milestone, and the file types that count (G6). */
const PROOF: Record<ProofKind, { label: string; categories: string[] | null }> = {
  contract: { label: 'Customer PO or contract', categories: ['contract'] },
  drawing: { label: 'Approved drawings / submittals', categories: ['drawing'] },
  delivery: { label: 'Signed delivery note', categories: [] },
  tc_certificate: { label: 'T&C / SAT certificate', categories: ['tc_certificate'] },
  handover_certificate: { label: 'Handover certificate', categories: ['handover_certificate'] },
  dlp_certificate: { label: 'Final acceptance (end of DLP)', categories: ['dlp_certificate'] },
  any: { label: 'Any project document', categories: null },
};
interface LinkedDocs {
  quotations: { id: string; number: string; revision: number; status: string; party: string }[];
  purchase_orders: {
    id: string;
    number: string;
    status: string;
    total: string;
    currency: string;
    party: string;
  }[];
  receipts: { id: string; number: string; purchase_order_number: string; date: string }[];
  deliveries: {
    id: string;
    number: string;
    received_on: string | null;
    pod_document_id: string | null;
  }[];
  invoices: {
    id: string;
    kind: string;
    number: string | null;
    status: string;
    total: string;
    currency: string;
    milestone_id: string | null;
    delivery_note: string | null;
  }[];
  bills?: {
    id: string;
    number: string | null;
    status: string;
    total: string;
    amount_paid: string;
    currency: string;
    supplier_invoice_no: string | null;
    party: string;
  }[];
  money?: {
    invoiced: string;
    received: string;
    outstanding: string;
    overdue: string;
    supplier_bills: string;
    supplier_paid: string;
  };
}
interface Project extends ProjectRow {
  customer_id: string | null;
  sales_order_id: string | null;
  location: string | null;
  description: string | null;
  budget_revision: number;
  budget_changed: boolean;
  wbs: Wbs[];
  milestones: Milestone[];
  approval: ApprovalSummary | null;
  tender_id: string | null;
  deal_no: string | null;
  stage: number;
  includes_installation: boolean;
  dlp_ends_on: string | null;
  stages: Record<string, string>;
  documents: LinkedDocs;
  closed_at?: string | null;
  installation: Installation | null;
  retention_pct: string;
  retention: { held: string; released: string } | null;
  variations: Variation[];
  order_lines: OrderLine[];
  production: {
    id: string;
    number: string;
    status: string;
    quantity: string;
    fat_result: string | null;
    sku: string;
  }[];
}
interface Variation {
  id: string;
  number: string;
  title: string;
  price_change: string;
  cost_change: string | null;
  status: string;
  customer_reference: string | null;
  customer_document_id: string | null;
  approval_request_id: string | null;
  approved_at: string | null;
  lines: VariationLine[];
}
/** PRJ-2: an item a variation adds or omits. */
interface VariationLine {
  id: string;
  sales_order_line_id: string | null;
  order_line_no: number | null;
  product_sku: string | null;
  model: string | null;
  description: string;
  uom: string;
  quantity_change: string;
  unit_price: string;
}
interface OrderLine {
  id: string;
  line_no: number;
  section_title: string | null;
  product_id: string | null;
  model: string | null;
  description: string;
  quantity: string;
  uom: string;
  unit_price: string;
  delivered_qty: string;
  invoiced_qty: string;
  variation_order_id: string | null;
}
interface Installation {
  checklist: { item: string; done: boolean; at?: string | null; note?: string | null }[];
  started_at: string;
  signed_off_at: string | null;
  signed_off_by_name: string | null;
  customer_signatory: string | null;
  sign_off_file_name: string | null;
  snags: {
    id: string;
    description: string;
    location: string | null;
    status: 'open' | 'closed';
    raised_at: string;
    raised_by_name: string | null;
    closing_note: string | null;
  }[];
}
interface Costs {
  contract_value: string;
  budget_cost: string;
  approved_budget_cost: string | null;
  actual_cost: string;
  committed_cost: string;
  forecast_cost: string;
  variance: string;
  budget_margin: string;
  forecast_margin: string;
  forecast_margin_pct: string | null;
  progress_pct: string;
  earned_revenue: string;
  invoiced: string;
  revenue_posted: string;
  cash_received: string;
  unbilled_revenue: string;
  wbs: {
    id: string | null;
    code: string;
    name: string;
    category: string;
    budget_cost: string;
    approved_budget_cost: string | null;
    actual_cost: string;
    remaining: string;
    used_pct: string | null;
  }[];
  by_category: { category: string; amount: string }[];
  commitments?: { po_number: string; open_value_base: string }[];
}
interface LedgerRow {
  id: string;
  posting_date: string;
  journal_number: string;
  source_type: string | null;
  source_number: string | null;
  account_code: string;
  account_name: string;
  wbs_code: string | null;
  cost_category: string | null;
  description: string | null;
  debit: string;
  credit: string;
}

const CATEGORIES = [
  'materials',
  'labour',
  'subcontract',
  'equipment',
  'engineering',
  'logistics',
  'other',
];

const NEXT: Record<string, { status: string; label: string }[]> = {
  draft: [{ status: 'cancelled', label: 'Cancel project' }],
  active: [
    { status: 'on_hold', label: 'Put on hold' },
    { status: 'completed', label: 'Mark completed' },
  ],
  on_hold: [
    { status: 'active', label: 'Resume' },
    { status: 'completed', label: 'Mark completed' },
  ],
  completed: [
    { status: 'active', label: 'Reopen' },
    { status: 'closed', label: 'Close project' },
  ],
};

export function ProjectList({ canCreate }: { canCreate: boolean }) {
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const qs = new URLSearchParams({ ...(status && { status }), ...(search && { search }) });
  const { data, error } = useApi<ProjectRow[]>(`/projects?${qs}`);
  const showCost = data?.some((p) => p.budget_cost !== undefined);
  return (
    <section>
      <div className="toolbar">
        <h2>Projects</h2>
        <input placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All</option>
          {[
            'draft',
            'pending_approval',
            'active',
            'on_hold',
            'completed',
            'closed',
            'cancelled',
          ].map((s) => (
            <option key={s} value={s}>
              {labelOf(s)}
            </option>
          ))}
        </select>
        <span className="grow" />
        {canCreate && (
          <button className="primary" onClick={() => setAdding(true)}>
            New project
          </button>
        )}
      </div>
      <ErrorText error={error} />
      {adding && <NewProject onCancel={() => setAdding(false)} />}
      <table>
        <thead>
          <tr>
            <th>Project</th>
            <th>Customer</th>
            <th>Manager</th>
            <th>Dates</th>
            <th>Status</th>
            <th className="num">Contract</th>
            {showCost && <th className="num">Budget cost</th>}
          </tr>
        </thead>
        <tbody>
          {data?.map((p) => (
            <tr key={p.id} className="click" onClick={() => go(`/projects/${p.id}`)}>
              <td>
                <strong>{p.code}</strong>
                <div className="muted">{p.name}</div>
              </td>
              <td>
                {p.customer_name ?? '–'}
                {p.sales_order_number && <div className="muted">{p.sales_order_number}</div>}
              </td>
              <td>{p.project_manager_name ?? '–'}</td>
              <td>
                {p.start_date || p.end_date
                  ? `${date(p.start_date)} – ${p.end_date ? date(p.end_date) : 'open'}`
                  : '–'}
              </td>
              <td>
                <Status value={p.status} />
              </td>
              <td className="num">{money(p.contract_value)}</td>
              {showCost && (
                <td className="num">{money(p.approved_budget_cost ?? p.budget_cost)}</td>
              )}
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={7} className="muted">
                No projects yet. Create one here, or from a sales order.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

function NewProject({ onCancel }: { onCancel: () => void }) {
  const customers = useApi<{ id: string; code: string; name: string }[]>('/customers').data;
  const [f, setF] = useState({
    code: '',
    name: '',
    customerId: '',
    contractValue: '',
    startDate: '',
    endDate: '',
    location: '',
  });
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title="New project">
      <div className="grid">
        <Field label="Code (blank: next number)">
          <input value={f.code} onChange={set('code')} />
        </Field>
        <Field label="Name" wide>
          <input value={f.name} onChange={set('name')} />
        </Field>
        <Field label="Customer">
          <select value={f.customerId} onChange={set('customerId')}>
            <option value="">–</option>
            {customers?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code} {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Contract value (AED, ex VAT)">
          <input value={f.contractValue} onChange={set('contractValue')} inputMode="decimal" />
        </Field>
        <Field label="Start">
          <input type="date" value={f.startDate} onChange={set('startDate')} />
        </Field>
        <Field label="End">
          <input type="date" value={f.endDate} onChange={set('endDate')} />
        </Field>
        <Field label="Location">
          <input value={f.location} onChange={set('location')} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.name}
          onClick={() =>
            action.run(async () => {
              const p = await post<{ id: string }>('/projects', {
                name: f.name,
                ...(f.code && { code: f.code }),
                customerId: f.customerId || null,
                contractValue: f.contractValue || undefined,
                startDate: f.startDate || null,
                endDate: f.endDate || null,
                location: f.location || null,
              });
              go(`/projects/${p.id}`);
            })
          }
        >
          Create
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </Card>
  );
}

export function ProjectPage({
  id,
  canManage,
  canInvoice,
}: {
  id: string;
  canManage: boolean;
  canInvoice: boolean;
}) {
  const { data: p, error, setData, reload } = useApi<Project>(`/projects/${id}`);
  const showCosts = p ? p.budget_cost !== undefined && p.budget_cost !== null : false;
  const costs = useApi<Costs>(showCosts ? `/projects/${id}/costs` : null);
  const [tab, setTab] = useState<'plan' | 'costs' | 'ledger'>('plan');
  const action = useAction();
  if (!p) return <ErrorText error={error} />;
  const editable = canManage && ['draft', 'active', 'on_hold'].includes(p.status);
  const refresh = async (next?: Project) => {
    if (next) setData(next);
    else await reload();
    if (showCosts) await costs.reload();
  };
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/projects">← Projects</Link>
      </div>
      <div className="toolbar">
        <h2>
          {p.code} <span className="muted">{p.name}</span>
        </h2>
        <Status value={p.status} />
        <span className="grow" />
        {canManage && (p.status === 'draft' || p.budget_changed) && showCosts && (
          <button
            className="primary"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => refresh(await post<Project>(`/projects/${id}/submit`)))
            }
          >
            {p.status === 'draft' ? 'Submit budget for approval' : 'Submit revised budget'}
          </button>
        )}
        {canManage && p.approval?.status === 'pending' && (
          <button
            disabled={action.busy}
            onClick={() =>
              action.run(async () => refresh(await post<Project>(`/projects/${id}/withdraw`)))
            }
          >
            Withdraw
          </button>
        )}
        {canManage &&
          NEXT[p.status]?.map((n) => (
            <button
              key={n.status}
              disabled={action.busy}
              onClick={() => {
                if (
                  ['cancelled', 'closed'].includes(n.status) &&
                  !window.confirm(`${n.label}? This is recorded in the audit trail.`)
                )
                  return;
                void action.run(async () =>
                  refresh(await post<Project>(`/projects/${id}/status`, { status: n.status })),
                );
              }}
            >
              {n.label}
            </button>
          ))}
      </div>
      <ErrorText error={action.error} />
      <StageBar project={p} canManage={canManage} onSaved={refresh} />
      <Card>
        <dl className="facts">
          <dt>Deal</dt>
          <dd>
            {p.tender_id ? <Link to={`/tenders/${p.tender_id}`}>Deal {p.deal_no}</Link> : '–'}
          </dd>
          <dt>Installation and T&amp;C</dt>
          <dd>
            {p.includes_installation ? 'In the contract' : 'Not in the contract (stage 6 skipped)'}
          </dd>
          <dt>Customer</dt>
          <dd>
            {p.customer_id ? (
              <Link to={`/customers/${p.customer_id}`}>{p.customer_name}</Link>
            ) : (
              '–'
            )}
          </dd>
          <dt>Sales order</dt>
          <dd>
            {p.sales_order_id ? (
              <Link to={`/sales-orders/${p.sales_order_id}`}>{p.sales_order_number}</Link>
            ) : (
              '–'
            )}
          </dd>
          <dt>Project manager</dt>
          <dd>{p.project_manager_name ?? '–'}</dd>
          <dt>Dates</dt>
          <dd>
            {p.start_date || p.end_date
              ? `${date(p.start_date)} – ${p.end_date ? date(p.end_date) : 'open'}`
              : '–'}
          </dd>
          <dt>Location</dt>
          <dd>{p.location ?? '–'}</dd>
          <dt>Contract value</dt>
          <dd>{money(p.contract_value, 'AED')} ex VAT</dd>
          {p.documents.money && (
            <>
              <dt>Invoiced</dt>
              <dd>
                {money(p.documents.money.invoiced, 'AED')} <span className="muted">incl. VAT</span>
              </dd>
              <dt>Received</dt>
              <dd>{money(p.documents.money.received, 'AED')}</dd>
              <dt>Outstanding</dt>
              <dd>
                {money(p.documents.money.outstanding, 'AED')}
                {Number(p.documents.money.overdue) > 0 && (
                  <span className="warning">
                    {' '}
                    · {money(p.documents.money.overdue, 'AED')} overdue
                  </span>
                )}
              </dd>
              {showCosts && (
                <>
                  <dt>Supplier bills</dt>
                  <dd>
                    {money(p.documents.money.supplier_bills, 'AED')}{' '}
                    <span className="muted">
                      · paid {money(p.documents.money.supplier_paid, 'AED')}
                    </span>
                  </dd>
                </>
              )}
            </>
          )}
          {showCosts && (
            <>
              <dt>Budget cost</dt>
              <dd>
                {money(p.budget_cost)}
                {p.approved_budget_cost !== null && (
                  <span className="muted">
                    {' '}
                    · approved {money(p.approved_budget_cost)} (revision {p.budget_revision})
                  </span>
                )}
                {p.budget_changed && <span className="warning"> · changed since approval</span>}
              </dd>
            </>
          )}
        </dl>
        {p.description && <p className="pre">{p.description}</p>}
      </Card>
      <ApprovalCard
        approval={p.approval}
        note="The budget becomes the project's cost baseline once approved."
      />
      <SubmittalsCard project={p} canManage={canManage} />
      {p.production?.length > 0 && (
        <Card title="Production">
          <table className="lines">
            <tbody>
              {p.production.map((o) => (
                <tr key={o.id}>
                  <td>
                    <Link to={`/production-orders/${o.id}`}>{o.number}</Link>
                  </td>
                  <td>{o.sku}</td>
                  <td className="num">{plain(o.quantity)}</td>
                  <td>{o.fat_result ? `FAT ${o.fat_result}` : '–'}</td>
                  <td>
                    <Status value={o.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {p.includes_installation && (
        <InstallationCard project={p} canManage={canManage} onChange={setData} />
      )}
      <VariationsCard project={p} canManage={canManage} onSaved={refresh} />
      <RetentionCard project={p} canManage={canManage} canInvoice={canInvoice} onSaved={refresh} />
      <RecordFiles entityType="project" entityId={p.id} />
      <RecordWorkbooks entityType="project" entityId={p.id} canCreate={canManage} />
      <div className="toolbar">
        <button className={tab === 'plan' ? 'primary' : ''} onClick={() => setTab('plan')}>
          WBS and milestones
        </button>
        {showCosts && (
          <>
            <button className={tab === 'costs' ? 'primary' : ''} onClick={() => setTab('costs')}>
              Costs and progress
            </button>
            <button className={tab === 'ledger' ? 'primary' : ''} onClick={() => setTab('ledger')}>
              Ledger postings
            </button>
          </>
        )}
      </div>
      {tab === 'plan' && (
        <>
          <WbsCard project={p} editable={editable && showCosts} onSaved={refresh} />
          <MilestonesCard
            project={p}
            editable={editable}
            canManage={canManage}
            canInvoice={canInvoice}
            onSaved={refresh}
          />
        </>
      )}
      {tab === 'plan' && <LinkedDocsCard d={p.documents} />}
      {tab === 'costs' && costs.data && <CostsCard c={costs.data} />}
      {tab === 'ledger' && <ProjectLedger id={id} />}
      <RecordTimeline entityType="project" entityId={id} />
      <LegacyHistory search={p.code} title="Project documents before the ERP" />
    </section>
  );
}

function WbsCard({
  project,
  editable,
  onSaved,
}: {
  project: Project;
  editable: boolean;
  onSaved: (p: Project) => Promise<void>;
}) {
  const parentCode = (w: Wbs) => project.wbs.find((x) => x.id === w.parent_id)?.code ?? '';
  const toRows = () =>
    project.wbs.map((w) => ({
      id: w.id as string | undefined,
      code: w.code,
      name: w.name,
      parentCode: parentCode(w),
      category: w.category,
      budgetCost: plain(w.budget_cost),
    }));
  const [rows, setRows] = useState(toRows);
  const [editing, setEditing] = useState(false);
  const action = useAction();
  const total = rows.reduce((s, r) => s + Number(r.budgetCost || 0), 0);
  const set = (i: number, k: string, v: string) =>
    setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  if (!editing)
    return (
      <Card
        title="Work breakdown structure"
        actions={
          editable && (
            <button
              onClick={() => {
                setRows(toRows());
                setEditing(true);
              }}
            >
              Edit WBS and budget
            </button>
          )
        }
      >
        <table className="lines">
          <thead>
            <tr>
              <th>Code</th>
              <th>Element</th>
              <th>Category</th>
              <th className="num">Budget</th>
              <th className="num">Approved</th>
            </tr>
          </thead>
          <tbody>
            {project.wbs.map((w) => (
              <tr key={w.id}>
                <td>{w.code}</td>
                <td>
                  {w.parent_id && <span className="muted">↳ </span>}
                  {w.name}
                </td>
                <td>{labelOf(w.category)}</td>
                <td className="num">{money(w.budget_cost)}</td>
                <td className="num muted">{money(w.approved_budget_cost)}</td>
              </tr>
            ))}
            {!project.wbs.length && (
              <tr>
                <td colSpan={5} className="muted">
                  No WBS yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
    );
  return (
    <Card title="Work breakdown structure">
      <p className="muted small">
        The budget is the sum of the elements. Changing it after approval needs a new approval.
      </p>
      <table className="lines">
        <thead>
          <tr>
            <th>Code</th>
            <th>Parent</th>
            <th>Element</th>
            <th>Category</th>
            <th className="num">Budget (AED)</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>
                <input value={r.code} onChange={(e) => set(i, 'code', e.target.value)} size={6} />
              </td>
              <td>
                <input
                  value={r.parentCode}
                  onChange={(e) => set(i, 'parentCode', e.target.value)}
                  size={6}
                />
              </td>
              <td>
                <input value={r.name} onChange={(e) => set(i, 'name', e.target.value)} />
              </td>
              <td>
                <select value={r.category} onChange={(e) => set(i, 'category', e.target.value)}>
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {labelOf(c)}
                    </option>
                  ))}
                </select>
              </td>
              <td className="num">
                <input
                  value={r.budgetCost}
                  onChange={(e) => set(i, 'budgetCost', e.target.value)}
                  size={10}
                  inputMode="decimal"
                />
              </td>
              <td>
                <button onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</button>
              </td>
            </tr>
          ))}
          <tr>
            <td colSpan={4}>
              <button
                onClick={() =>
                  setRows([
                    ...rows,
                    {
                      id: undefined,
                      code: String(rows.length + 1),
                      name: '',
                      parentCode: '',
                      category: 'other',
                      budgetCost: '',
                    },
                  ])
                }
              >
                Add element
              </button>
            </td>
            <td className="num">
              <strong>{money(total)}</strong>
            </td>
            <td />
          </tr>
        </tbody>
      </table>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy}
          onClick={() =>
            action.run(async () => {
              const next = await api<Project>(`/projects/${project.id}/wbs`, {
                method: 'PUT',
                body: JSON.stringify({
                  nodes: rows.map((r) => ({
                    ...(r.id && { id: r.id }),
                    code: r.code,
                    name: r.name,
                    parentCode: r.parentCode || null,
                    category: r.category,
                    budgetCost: r.budgetCost || '0',
                  })),
                }),
              });
              setEditing(false);
              await onSaved(next);
            })
          }
        >
          Save
        </button>
        <button onClick={() => setEditing(false)}>Cancel</button>
      </div>
    </Card>
  );
}

function MilestonesCard({
  project,
  editable,
  canManage,
  canInvoice,
  onSaved,
}: {
  project: Project;
  editable: boolean;
  canManage: boolean;
  canInvoice: boolean;
  onSaved: (p?: Project) => Promise<void>;
}) {
  const toRows = () =>
    project.milestones.map((m) => ({
      id: m.id as string | undefined,
      name: m.name,
      wbsCode: m.wbs_code ?? '',
      dueDate: m.due_date ?? '',
      billingPct: plain(m.billing_pct),
      amount: plain(m.amount),
      stage: m.stage ? String(m.stage) : '',
      locked: m.status !== 'planned',
    }));
  const [rows, setRows] = useState(toRows);
  const [editing, setEditing] = useState(false);
  const action = useAction();
  const set = (i: number, k: string, v: string) =>
    setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const billedPct = project.milestones.reduce((s, m) => s + Number(m.billing_amount), 0);
  if (!editing)
    return (
      <Card
        title="Milestones and billing plan"
        actions={
          editable && (
            <button
              onClick={() => {
                setRows(toRows());
                setEditing(true);
              }}
            >
              Edit milestones
            </button>
          )
        }
      >
        <ErrorText error={action.error} />
        <table className="lines">
          <thead>
            <tr>
              <th>Milestone</th>
              <th>Stage</th>
              <th>Due</th>
              <th className="num">Billing</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {project.milestones.map((m) => (
              <tr key={m.id}>
                <td>
                  {m.name}
                  {m.notes && <div className="muted small">{m.notes}</div>}
                </td>
                <td>{m.stage ? `${m.stage} ${project.stages[m.stage]}` : '–'}</td>
                <td>{date(m.due_date)}</td>
                <td className="num">
                  {money(m.billing_amount)}
                  {m.billing_pct && <div className="muted small">{pct(m.billing_pct)}</div>}
                </td>
                <td>
                  <Status value={m.status} />
                  {m.achieved_at && <div className="muted small">{date(m.achieved_at)}</div>}
                  {(m.proof_file_name || m.proof_delivery_note) && (
                    <div className="muted small">
                      Proof: {m.proof_file_name ?? `signed ${m.proof_delivery_note}`}
                    </div>
                  )}
                </td>
                <td>
                  {m.invoice_id ? (
                    <Link to={`/invoices/${m.invoice_id}`}>
                      {m.invoice_number ?? 'Draft invoice'}
                    </Link>
                  ) : (
                    <>
                      {canManage &&
                        m.status === 'planned' &&
                        project.status === 'active' &&
                        (!m.stage || project.stage >= m.stage) && (
                          <MarkDone project={project} milestone={m} onSaved={onSaved} />
                        )}
                      {m.status === 'planned' && m.stage && project.stage < m.stage && (
                        <span className="muted small">At stage {m.stage}</span>
                      )}
                      {canInvoice && m.status === 'achieved' && Number(m.billing_amount) > 0 && (
                        <button
                          className="primary"
                          disabled={action.busy}
                          onClick={() =>
                            action.run(async () => {
                              const inv = await post<{ id: string }>(
                                `/finance/invoices/from-milestone/${m.id}`,
                              );
                              go(`/invoices/${inv.id}`);
                            })
                          }
                        >
                          Draft invoice
                        </button>
                      )}
                    </>
                  )}
                </td>
              </tr>
            ))}
            {!project.milestones.length && (
              <tr>
                <td colSpan={6} className="muted">
                  No milestones yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {project.milestones.length > 0 && (
          <p className="muted small">
            Planned billing {money(billedPct)} of {money(project.contract_value)} contract value.
          </p>
        )}
      </Card>
    );
  return (
    <Card title="Milestones and billing plan">
      <TemplatePicker
        projectId={project.id}
        onPick={(ms) =>
          setRows([
            ...rows.filter((r) => r.locked),
            ...ms.map((m) => ({
              id: undefined,
              name: m.name,
              wbsCode: '',
              dueDate: m.dueDate ?? '',
              billingPct: m.billingPct ?? '',
              amount: '',
              stage: m.stage ? String(m.stage) : '',
              locked: false,
            })),
          ])
        }
      />
      <p className="muted small">
        Bill by percentage of the contract value or by a fixed amount. Achieved and invoiced
        milestones cannot change.
      </p>
      <table className="lines">
        <thead>
          <tr>
            <th>Milestone</th>
            <th>Earned at stage</th>
            <th>WBS code</th>
            <th>Due</th>
            <th className="num">%</th>
            <th className="num">or amount</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>
                <input
                  value={r.name}
                  disabled={r.locked}
                  onChange={(e) => set(i, 'name', e.target.value)}
                />
              </td>
              <td>
                <select
                  value={r.stage}
                  disabled={r.locked}
                  onChange={(e) => set(i, 'stage', e.target.value)}
                >
                  <option value="">–</option>
                  {Object.entries(project.stages).map(([k, v]) => (
                    <option key={k} value={k}>
                      {k} {v}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input
                  value={r.wbsCode}
                  size={6}
                  disabled={r.locked}
                  onChange={(e) => set(i, 'wbsCode', e.target.value)}
                />
              </td>
              <td>
                <input
                  type="date"
                  value={r.dueDate}
                  disabled={r.locked}
                  onChange={(e) => set(i, 'dueDate', e.target.value)}
                />
              </td>
              <td className="num">
                <input
                  value={r.billingPct}
                  size={5}
                  disabled={r.locked}
                  onChange={(e) => set(i, 'billingPct', e.target.value)}
                />
              </td>
              <td className="num">
                <input
                  value={r.amount}
                  size={10}
                  disabled={r.locked}
                  onChange={(e) => set(i, 'amount', e.target.value)}
                />
              </td>
              <td>
                {!r.locked && (
                  <button onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</button>
                )}
              </td>
            </tr>
          ))}
          <tr>
            <td colSpan={6}>
              <button
                onClick={() =>
                  setRows([
                    ...rows,
                    {
                      id: undefined,
                      name: '',
                      wbsCode: '',
                      dueDate: '',
                      billingPct: '',
                      amount: '',
                      stage: '',
                      locked: false,
                    },
                  ])
                }
              >
                Add milestone
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy}
          onClick={() =>
            action.run(async () => {
              const next = await api<Project>(`/projects/${project.id}/milestones`, {
                method: 'PUT',
                body: JSON.stringify({
                  milestones: rows.map((r) => ({
                    ...(r.id && { id: r.id }),
                    name: r.name,
                    wbsCode: r.wbsCode || null,
                    dueDate: r.dueDate || null,
                    billingPct: r.billingPct || null,
                    amount: r.amount || null,
                    stage: r.stage ? Number(r.stage) : null,
                  })),
                }),
              });
              setEditing(false);
              await onSaved(next);
            })
          }
        >
          Save
        </button>
        <button onClick={() => setEditing(false)}>Cancel</button>
      </div>
    </Card>
  );
}

function CostsCard({ c }: { c: Costs }) {
  const over = Number(c.variance) < 0;
  return (
    <>
      <Card title="Budget, actual and forecast">
        <dl className="facts">
          <dt>Contract value</dt>
          <dd>{money(c.contract_value)}</dd>
          <dt>Budget cost</dt>
          <dd>
            {money(c.approved_budget_cost ?? c.budget_cost)}
            {c.approved_budget_cost === null && <span className="muted"> (not yet approved)</span>}
          </dd>
          <dt>Actual cost</dt>
          <dd>{money(c.actual_cost)}</dd>
          <dt>Committed (open POs)</dt>
          <dd>{money(c.committed_cost)}</dd>
          <dt>Forecast at completion</dt>
          <dd>
            {money(c.forecast_cost)}{' '}
            <span className={over ? 'warning' : 'muted'}>
              ({over ? 'over' : 'within'} budget by {money(Math.abs(Number(c.variance)))})
            </span>
          </dd>
          <dt>Forecast margin</dt>
          <dd>
            {money(c.forecast_margin)} · {pct(c.forecast_margin_pct)}
          </dd>
        </dl>
      </Card>
      <Card title="Progress and revenue (cost-to-cost)">
        <p className="muted small">
          Progress is actual cost over forecast cost. Earned revenue less invoiced is unbilled
          revenue (a contract asset) when positive, or billing in advance (a contract liability)
          when negative.
        </p>
        <dl className="facts">
          <dt>Progress</dt>
          <dd>{pct(c.progress_pct)}</dd>
          <dt>Earned revenue</dt>
          <dd>{money(c.earned_revenue)}</dd>
          <dt>Invoiced (net)</dt>
          <dd>{money(c.invoiced)}</dd>
          <dt>{Number(c.unbilled_revenue) >= 0 ? 'Unbilled revenue' : 'Billed in advance'}</dt>
          <dd>{money(Math.abs(Number(c.unbilled_revenue)))}</dd>
          <dt>Cash received</dt>
          <dd>{money(c.cash_received)}</dd>
        </dl>
      </Card>
      <Card title="By WBS element">
        <table className="lines">
          <thead>
            <tr>
              <th>Code</th>
              <th>Element</th>
              <th className="num">Budget</th>
              <th className="num">Actual</th>
              <th className="num">Remaining</th>
              <th className="num">Used</th>
            </tr>
          </thead>
          <tbody>
            {c.wbs.map((w) => (
              <tr key={w.id ?? 'none'}>
                <td>{w.code}</td>
                <td>{w.name}</td>
                <td className="num">{money(w.approved_budget_cost ?? w.budget_cost)}</td>
                <td className="num">{money(w.actual_cost)}</td>
                <td className={`num${Number(w.remaining) < 0 ? ' warning' : ''}`}>
                  {money(w.remaining)}
                </td>
                <td className="num">{pct(w.used_pct)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {c.by_category.length > 0 && (
          <p className="muted small">
            By kind:{' '}
            {c.by_category.map((b) => `${labelOf(b.category)} ${money(b.amount)}`).join(' · ')}
          </p>
        )}
      </Card>
    </>
  );
}

function ProjectLedger({ id }: { id: string }) {
  const { data, error } = useApi<LedgerRow[]>(`/projects/${id}/ledger`);
  return (
    <Card title="Ledger postings tagged to the project">
      <ErrorText error={error} />
      <div className="scroll">
        <table className="lines">
          <thead>
            <tr>
              <th>Date</th>
              <th>Journal</th>
              <th>Source</th>
              <th>Account</th>
              <th>WBS</th>
              <th>Description</th>
              <th className="num">Debit</th>
              <th className="num">Credit</th>
            </tr>
          </thead>
          <tbody>
            {data?.map((e) => (
              <tr key={e.id}>
                <td>{date(e.posting_date)}</td>
                <td>{e.journal_number}</td>
                <td>
                  {e.source_number ?? '–'}
                  {e.source_type && <div className="muted small">{labelOf(e.source_type)}</div>}
                </td>
                <td>
                  {e.account_code} <span className="muted">{e.account_name}</span>
                </td>
                <td>{e.wbs_code ?? '–'}</td>
                <td>{e.description}</td>
                <td className="num">{Number(e.debit) ? money(e.debit) : ''}</td>
                <td className="num">{Number(e.credit) ? money(e.credit) : ''}</td>
              </tr>
            ))}
            {data?.length === 0 && (
              <tr>
                <td colSpan={8} className="muted">
                  Nothing posted to this project yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** The 9 project stages, the current one highlighted, and a control to move. */
function StageBar({
  project,
  canManage,
  onSaved,
}: {
  project: Project;
  canManage: boolean;
  onSaved: (p?: Project) => Promise<void>;
}) {
  const action = useAction();
  const stages = Object.entries(project.stages)
    .map(([k, v]) => ({ n: Number(k), name: v }))
    .filter((s) => s.n !== 6 || project.includes_installation);
  const next = stages.find((s) => s.n > project.stage);
  const move = (stage: number) => {
    let note: string | null = null;
    if (stage < project.stage) {
      note = window.prompt('Why does the project go back a stage?');
      if (!note) return;
    }
    let dlpEndsOn: string | undefined;
    if (stage === 8) dlpEndsOn = window.prompt('Warranty / DLP ends on (YYYY-MM-DD)?') ?? undefined;
    void action.run(async () =>
      onSaved(
        await post<Project>(`/projects/${project.id}/stage`, {
          stage,
          ...(note && { note }),
          ...(dlpEndsOn && { dlpEndsOn }),
        }),
      ),
    );
  };
  const editable = canManage && !['cancelled', 'closed'].includes(project.status);
  return (
    <Card title="Project stage">
      <ol className="stage-bar" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', padding: 0 }}>
        {stages.map((s) => (
          <li
            key={s.n}
            style={{
              listStyle: 'none',
              ...(s.n === project.stage && {
                background: 'var(--primary)',
                color: '#fff',
                fontWeight: 600,
              }),
              ...(s.n < project.stage && { background: 'var(--primary-soft)' }),
            }}
            className="tag"
            aria-current={s.n === project.stage ? 'step' : undefined}
          >
            {s.n < project.stage ? '✓ ' : ''}
            {s.n} {s.name}
          </li>
        ))}
      </ol>
      {project.dlp_ends_on && <p className="muted small">DLP ends {date(project.dlp_ends_on)}</p>}
      {editable && (
        <div className="toolbar">
          {next && (
            <button className="primary" disabled={action.busy} onClick={() => move(next.n)}>
              Move to {next.n} {next.name}
            </button>
          )}
          <select
            value=""
            aria-label="Go to stage"
            onChange={(e) => e.target.value && move(Number(e.target.value))}
          >
            <option value="">Go to stage…</option>
            {stages
              .filter((s) => s.n !== project.stage)
              .map((s) => (
                <option key={s.n} value={s.n}>
                  {s.n} {s.name}
                </option>
              ))}
          </select>
        </div>
      )}
      <ErrorText error={action.error} />
    </Card>
  );
}

/** Mark a milestone done: pick the proof (a project document or a signed delivery note). */
function MarkDone({
  project,
  milestone,
  onSaved,
}: {
  project: Project;
  milestone: Milestone;
  onSaved: (p?: Project) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [proof, setProof] = useState('');
  const docs = useApi<{ id: string; file_name: string; category: string | null }[]>(
    open ? `/documents?entityType=project&entityId=${project.id}` : null,
  );
  const action = useAction();
  if (!open) return <button onClick={() => setOpen(true)}>Mark done…</button>;
  const kind = PROOF[milestone.proof_kind ?? 'any'];
  const signed =
    milestone.proof_kind === 'delivery' || milestone.proof_kind === 'any' || !milestone.proof_kind
      ? project.documents.deliveries.filter((d) => d.pod_document_id)
      : [];
  // A file proves one milestone only, and only a file of the right type.
  const usedIds = new Set(
    project.milestones.filter((x) => x.id !== milestone.id).map((x) => x.proof_document_id),
  );
  const files = (docs.data ?? []).filter(
    (d) =>
      !usedIds.has(d.id) &&
      (kind.categories === null || kind.categories.includes(d.category ?? '')),
  );
  return (
    <div>
      <div className="muted small">Proof needed: {kind.label}</div>
      <select value={proof} onChange={(e) => setProof(e.target.value)} aria-label="Proof">
        <option value="">Proof…</option>
        {signed.map((d) => (
          <option key={d.id} value={`gi:${d.id}`}>
            Signed delivery note {d.number}
          </option>
        ))}
        {files.map((d) => (
          <option key={d.id} value={`doc:${d.id}`}>
            {d.file_name}
            {d.category ? ` (${d.category})` : ''}
          </option>
        ))}
      </select>{' '}
      <button
        className="primary"
        disabled={!proof || action.busy}
        onClick={() =>
          action.run(async () => {
            const [kind, id] = proof.split(':');
            await onSaved(
              await post<Project>(`/projects/${project.id}/milestones/${milestone.id}/achieve`, {
                ...(kind === 'gi' ? { proofGoodsIssueId: id } : { proofDocumentId: id }),
              }),
            );
            setOpen(false);
          })
        }
      >
        Done
      </button>{' '}
      <button onClick={() => setOpen(false)}>Cancel</button>
      {docs.data && !files.length && !signed.length && (
        <div className="muted small">
          Nothing to pick yet: upload the {kind.label.toLowerCase()} under Files and choose that
          type.
        </div>
      )}
      <ErrorText error={action.error} />
    </div>
  );
}

/** Every document of the project: quotes, supplier POs and receipts, deliveries, invoices. */
function LinkedDocsCard({ d }: { d: LinkedDocs }) {
  const rows: { group: string; to: string | null; label: string; detail: string }[] = [
    ...d.quotations.map((q) => ({
      group: 'Quotation',
      to: `/quotations/${q.id}`,
      label: `${q.number}${q.revision ? ` R${q.revision}` : ''}`,
      detail: `${q.party} · ${labelOf(q.status)}`,
    })),
    ...d.purchase_orders.map((po) => ({
      group: 'Supplier PO',
      to: `/purchase-orders/${po.id}`,
      label: po.number,
      detail: `${po.party} · ${labelOf(po.status)} · ${money(po.total, po.currency)}`,
    })),
    ...d.receipts.map((r) => ({
      group: 'Goods received',
      to: null,
      label: r.number,
      detail: `PO ${r.purchase_order_number} · ${date(r.date)}`,
    })),
    ...d.deliveries.map((g) => ({
      group: 'Delivery note',
      to: null,
      label: g.number,
      detail: g.pod_document_id
        ? `signed${g.received_on ? ` ${date(g.received_on)}` : ''}`
        : 'not signed yet',
    })),
    ...d.invoices.map((i) => ({
      group: i.kind === 'credit_note' ? 'Credit note' : 'Invoice',
      to: `/invoices/${i.id}`,
      label: i.number ?? 'Draft',
      detail: `${labelOf(i.status)} · ${money(i.total, i.currency)}${i.milestone_id ? ' · milestone' : ''}${i.delivery_note ? ` · ${i.delivery_note}` : ''}`,
    })),
    ...(d.bills ?? []).map((b) => ({
      group: 'Supplier bill',
      to: `/bills/${b.id}`,
      label: b.number ?? 'Draft',
      detail: `${b.party}${b.supplier_invoice_no ? ` inv. ${b.supplier_invoice_no}` : ''} · ${labelOf(b.status)} · ${money(b.total, b.currency)}`,
    })),
  ];
  return (
    <Card title="Project documents">
      {rows.length === 0 ? (
        <p className="muted">No documents yet.</p>
      ) : (
        <table className="lines">
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td className="muted">{r.group}</td>
                <td>{r.to ? <Link to={r.to}>{r.label}</Link> : r.label}</td>
                <td className="muted">{r.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

interface TemplateMilestone {
  name: string;
  billingPct?: string | null;
  stage?: number | null;
  dueDate?: string | null;
}

/** Start the billing plan from the payment terms or a template. */
function TemplatePicker({
  projectId,
  onPick,
}: {
  projectId: string;
  onPick: (m: TemplateMilestone[]) => void;
}) {
  const { data } = useApi<{ key: string; label: string; milestones: TemplateMilestone[] }[]>(
    `/projects/${projectId}/milestone-templates`,
  );
  if (!data?.length) return null;
  return (
    <div className="toolbar">
      <select
        value=""
        aria-label="Start from a template"
        onChange={(e) => {
          const t = data.find((x) => x.key === e.target.value);
          if (t) onPick(t.milestones);
        }}
      >
        <option value="">Start from…</option>
        {data.map((t) => (
          <option key={t.key} value={t.key}>
            {t.label}
          </option>
        ))}
      </select>
      <span className="muted small">Replaces the milestones not yet done; save to keep.</span>
    </div>
  );
}

/** Installation record (G8): checklist, snags and the customer's sign-off. */
function InstallationCard({
  project: p,
  canManage,
  onChange,
}: {
  project: Project;
  canManage: boolean;
  onChange: (p: Project) => void;
}) {
  const inst = p.installation;
  const action = useAction();
  const [snag, setSnag] = useState('');
  const [signing, setSigning] = useState(false);
  const [sign, setSign] = useState({ customerSignatory: '', documentId: '' });
  const docs = useApi<{ id: string; file_name: string; category: string | null }[]>(
    signing ? `/documents?entityType=project&entityId=${p.id}` : null,
  );
  const call = (path: string, body: object = {}) =>
    action.run(async () => onChange(await post<Project>(`/projects/${p.id}/${path}`, body)));
  if (!inst)
    return (
      <Card title="Installation record">
        <p className="muted">
          Checklist, snags and the customer's sign-off. Handover (stage 7) needs the signed-off
          record.
        </p>
        <ErrorText error={action.error} />
        {canManage && (
          <button disabled={action.busy || p.stage < 4} onClick={() => call('installation')}>
            Start the installation record
          </button>
        )}
      </Card>
    );
  const locked = !!inst.signed_off_at || !canManage;
  const open = inst.snags.filter((x) => x.status === 'open');
  return (
    <Card title="Installation record">
      {inst.signed_off_at ? (
        <p>
          Signed off {date(inst.signed_off_at)} by {inst.customer_signatory} (recorded by{' '}
          {inst.signed_off_by_name ?? '–'})
          {inst.sign_off_file_name && ` · ${inst.sign_off_file_name}`}
        </p>
      ) : (
        <p className="muted small">
          {inst.checklist.filter((c) => c.done).length} of {inst.checklist.length} done ·{' '}
          {open.length} open snag(s)
        </p>
      )}
      <ul className="checklist">
        {inst.checklist.map((c, index) => (
          <li key={index}>
            <label>
              <input
                type="checkbox"
                checked={c.done}
                disabled={locked || action.busy}
                onChange={(e) => call('installation/check', { index, done: e.target.checked })}
              />{' '}
              {c.item}
              {c.at && <span className="muted small"> · {date(c.at)}</span>}
            </label>
          </li>
        ))}
      </ul>
      <h4>Snags</h4>
      {inst.snags.length === 0 && <p className="muted small">None recorded.</p>}
      <ul>
        {inst.snags.map((x) => (
          <li key={x.id}>
            <Status value={x.status} /> {x.description}
            {x.location && <span className="muted"> · {x.location}</span>}
            {x.closing_note && <span className="muted"> · {x.closing_note}</span>}
            {x.status === 'open' && !locked && (
              <button
                className="link"
                disabled={action.busy}
                onClick={() => {
                  const note = window.prompt('How was it fixed?');
                  if (note) void call(`snags/${x.id}/close`, { note });
                }}
              >
                Close
              </button>
            )}
          </li>
        ))}
      </ul>
      {!locked && (
        <div className="buttons">
          <input placeholder="New snag" value={snag} onChange={(e) => setSnag(e.target.value)} />
          <button
            disabled={action.busy || !snag.trim()}
            onClick={async () => {
              await call('snags', { description: snag.trim() });
              setSnag('');
            }}
          >
            Add snag
          </button>
          <span className="grow" />
          <button className="primary" disabled={action.busy} onClick={() => setSigning(true)}>
            Customer sign-off
          </button>
        </div>
      )}
      {signing && !locked && (
        <div className="grid">
          <Field label="Signed by (customer)">
            <input
              value={sign.customerSignatory}
              onChange={(e) => setSign({ ...sign, customerSignatory: e.target.value })}
            />
          </Field>
          <Field label="Signed T&C / SAT certificate (filed on the project)">
            <select
              value={sign.documentId}
              onChange={(e) => setSign({ ...sign, documentId: e.target.value })}
            >
              <option value="">Choose…</option>
              {(docs.data ?? [])
                .filter((d) => d.category === 'tc_certificate')
                .map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.file_name}
                  </option>
                ))}
            </select>
          </Field>
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy || !sign.documentId || sign.customerSignatory.trim().length < 2}
              onClick={() => call('installation/sign-off', sign)}
            >
              Record sign-off
            </button>
            <button onClick={() => void docs.reload()}>Refresh files</button>
          </div>
        </div>
      )}
      <ErrorText error={action.error} />
    </Card>
  );
}

interface Submittal {
  id: string;
  number: string;
  revision: number;
  kind: string;
  title: string;
  product_id: string | null;
  product_sku: string | null;
  product_name: string | null;
  status: string;
  submitted_on: string | null;
  due_on: string | null;
  document_name: string | null;
  responded_on: string | null;
  response_by: string | null;
  response_note: string | null;
  response_document_name: string | null;
  submitted_by_name: string | null;
  recorded_by_name: string | null;
  latest: boolean;
  overdue: boolean;
}
interface SubmittalRegister {
  drawings_required: boolean;
  drawings_note: string | null;
  drawings_set_at: string | null;
  drawings_set_by_name: string | null;
  gate: { ok: boolean; waived: boolean; reason: string | null };
  products: { id: string; sku: string; name: string }[];
  items: Submittal[];
}

const SUBMITTAL_KINDS: Record<string, string> = {
  shop_drawing: 'Shop drawing',
  technical: 'Technical / material',
  sample: 'Sample',
  method_statement: 'Method statement',
  as_built: 'As-built drawing',
  other: 'Other',
};
/** The customer's answer codes. */
const SUBMITTAL_STATUS: Record<string, { label: string; tone: string }> = {
  draft: { label: 'Draft', tone: 'draft' },
  submitted: { label: 'With the customer', tone: 'sent' },
  approved: { label: 'A · Approved', tone: 'approved' },
  approved_as_noted: { label: 'B · Approved as noted', tone: 'approved' },
  revise_resubmit: { label: 'C · Revise and resubmit', tone: 'on_hold' },
  rejected: { label: 'D · Rejected', tone: 'rejected' },
  withdrawn: { label: 'Withdrawn', tone: 'cancelled' },
};
const ANSWERS = ['approved', 'approved_as_noted', 'revise_resubmit', 'rejected'];
const todayIso = () => new Date().toLocaleDateString('en-CA');

/**
 * Submittal register (PRJ-4): drawings and documents sent to the customer
 * for approval, by number and revision, with the customer's answer on file.
 * Approved shop drawings open stage 3 and production (MFG-4).
 */
function SubmittalsCard({ project: p, canManage }: { project: Project; canManage: boolean }) {
  const canEdit = can('projects.submittals.manage');
  const reg = useApi<SubmittalRegister>(`/projects/${p.id}/submittals`);
  const action = useAction();
  const [showAll, setShowAll] = useState(false);
  const [create, setCreate] = useState<null | { kind: string; title: string; productId: string }>(
    null,
  );
  const [send, setSend] = useState<null | {
    id: string;
    documentId: string;
    submittedOn: string;
    dueOn: string;
  }>(null);
  const [answer, setAnswer] = useState<null | {
    id: string;
    status: string;
    respondedOn: string;
    responseBy: string;
    note: string;
    documentId: string;
  }>(null);
  const docs = useApi<{ id: string; file_name: string; category: string | null }[]>(
    send || answer ? `/documents?entityType=project&entityId=${p.id}` : null,
  );
  const r = reg.data;
  if (!r)
    return reg.error ? (
      <Card title="Submittal register">
        <ErrorText error={reg.error} />
      </Card>
    ) : null;
  const live = !['closed', 'cancelled'].includes(p.status);
  const edit = canEdit && live;
  const call = (path: string, body: object = {}, method = 'POST') =>
    action.run(async () => {
      reg.setData(await api<SubmittalRegister>(path, { method, body: JSON.stringify(body) }));
      return true;
    });
  const rows = showAll ? r.items : r.items.filter((i) => i.latest);
  const older = r.items.length - r.items.filter((i) => i.latest).length;
  const fileOptions = (
    <>
      <option value="">Choose a file on the project…</option>
      {(docs.data ?? []).map((d) => (
        <option key={d.id} value={d.id}>
          {d.file_name}
          {d.category ? ` (${d.category})` : ''}
        </option>
      ))}
    </>
  );
  const waive = async () => {
    const note = await ask('No customer drawing approval needed', {
      label: 'Why (standard product, supply only…)',
      required: true,
      multiline: true,
      confirm: 'Record',
    });
    if (note) await call(`/projects/${p.id}/drawing-approval`, { required: false, note }, 'PUT');
  };
  return (
    <Card
      title="Submittal register"
      actions={
        older > 0 && (
          <button className="link" onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Latest revisions only' : `Show all revisions (${older} older)`}
          </button>
        )
      }
    >
      {r.gate.waived ? (
        <p className="muted small">
          No customer drawing approval needed: {r.drawings_note}
          {r.drawings_set_by_name && ` (recorded by ${r.drawings_set_by_name}`}
          {r.drawings_set_at &&
            `${r.drawings_set_by_name ? ', ' : ' ('}${date(r.drawings_set_at)})`}
          {canManage && live && (
            <>
              {' '}
              <button
                className="link"
                disabled={action.busy}
                onClick={() =>
                  void call(`/projects/${p.id}/drawing-approval`, { required: true }, 'PUT')
                }
              >
                The customer approves drawings after all
              </button>
            </>
          )}
        </p>
      ) : r.gate.ok ? (
        <p className="small">
          Shop drawings approved by the customer: procurement (stage 3) and production can go ahead.
        </p>
      ) : (
        <p className="warning small">
          {r.gate.reason}. Procurement (stage 3) and production wait for the customer&apos;s
          approval (code A or B).
          {canManage && live && (
            <>
              {' '}
              <button className="link" disabled={action.busy} onClick={() => void waive()}>
                No drawing approval needed…
              </button>
            </>
          )}
        </p>
      )}
      {rows.length > 0 && (
        <table className="lines">
          <thead>
            <tr>
              <th>Number</th>
              <th>What</th>
              <th>Sent</th>
              <th>Reply due</th>
              <th>Customer&apos;s answer</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const st = SUBMITTAL_STATUS[s.status] ?? { label: s.status, tone: s.status };
              return (
                <tr key={s.id} className={s.latest ? undefined : 'muted'}>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {s.number}
                    <div className="muted small">Rev {s.revision}</div>
                  </td>
                  <td>
                    {s.title}
                    <div className="muted small">
                      {SUBMITTAL_KINDS[s.kind] ?? s.kind}
                      {s.product_sku ? ` · ${s.product_sku}` : ''}
                    </div>
                  </td>
                  <td>
                    {s.submitted_on ? date(s.submitted_on) : '–'}
                    {s.document_name && <div className="muted small">{s.document_name}</div>}
                  </td>
                  <td>
                    {s.due_on ? date(s.due_on) : '–'}
                    {s.overdue && (
                      <div>
                        <span className="status status-overdue">Overdue</span>
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`status status-${st.tone}`}>{st.label}</span>
                    {s.responded_on && (
                      <div className="muted small">
                        {date(s.responded_on)}
                        {s.response_by && ` · ${s.response_by}`}
                        {s.response_document_name && ` · ${s.response_document_name}`}
                      </div>
                    )}
                    {s.response_note && <div className="small pre">{s.response_note}</div>}
                  </td>
                  <td>
                    {edit && s.latest && s.status === 'draft' && (
                      <button
                        className="link"
                        disabled={action.busy}
                        onClick={() => {
                          setAnswer(null);
                          setSend({ id: s.id, documentId: '', submittedOn: todayIso(), dueOn: '' });
                        }}
                      >
                        Send…
                      </button>
                    )}
                    {edit && s.status === 'submitted' && (
                      <button
                        className="link"
                        disabled={action.busy}
                        onClick={() => {
                          setSend(null);
                          setAnswer({
                            id: s.id,
                            status: 'approved',
                            respondedOn: todayIso(),
                            responseBy: '',
                            note: '',
                            documentId: '',
                          });
                        }}
                      >
                        Record answer…
                      </button>
                    )}
                    {edit &&
                      s.latest &&
                      ['approved_as_noted', 'revise_resubmit', 'rejected'].includes(s.status) && (
                        <button
                          className="link"
                          disabled={action.busy}
                          onClick={() => void call(`/projects/submittals/${s.id}/revise`)}
                        >
                          New revision
                        </button>
                      )}
                    {edit && ['draft', 'submitted'].includes(s.status) && (
                      <button
                        className="link"
                        disabled={action.busy}
                        onClick={async () => {
                          const reason = await ask(`Withdraw ${s.number} rev ${s.revision}`, {
                            label: 'Why is it no longer needed?',
                            required: true,
                            confirm: 'Withdraw',
                          });
                          if (reason)
                            await call(`/projects/submittals/${s.id}/withdraw`, { reason });
                        }}
                      >
                        Withdraw…
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {!rows.length && (
        <p className="muted small">
          Nothing sent to the customer yet. Record each shop drawing, technical submittal, sample or
          method statement here, file the document under Files, and record the customer&apos;s
          answer when it comes back.
        </p>
      )}
      {send && (
        <div className="grid">
          <Field label="File sent (filed on the project)">
            <select
              value={send.documentId}
              onChange={(e) => setSend({ ...send, documentId: e.target.value })}
            >
              {fileOptions}
            </select>
          </Field>
          <Field label="Date sent">
            <input
              type="date"
              value={send.submittedOn}
              onChange={(e) => setSend({ ...send, submittedOn: e.target.value })}
            />
          </Field>
          <Field label="Reply due (default 14 days)">
            <input
              type="date"
              value={send.dueOn}
              onChange={(e) => setSend({ ...send, dueOn: e.target.value })}
            />
          </Field>
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy || !send.documentId}
              onClick={async () => {
                const ok = await call(`/projects/submittals/${send.id}/submit`, {
                  documentId: send.documentId,
                  submittedOn: send.submittedOn || null,
                  dueOn: send.dueOn || null,
                });
                if (ok) setSend(null);
              }}
            >
              Record as sent
            </button>
            <button onClick={() => void docs.reload()}>Refresh files</button>
            <button onClick={() => setSend(null)}>Cancel</button>
          </div>
        </div>
      )}
      {answer && (
        <div className="grid">
          <Field label="Customer's answer">
            <select
              value={answer.status}
              onChange={(e) => setAnswer({ ...answer, status: e.target.value })}
            >
              {ANSWERS.map((a) => (
                <option key={a} value={a}>
                  {SUBMITTAL_STATUS[a].label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Date of the reply">
            <input
              type="date"
              value={answer.respondedOn}
              onChange={(e) => setAnswer({ ...answer, respondedOn: e.target.value })}
            />
          </Field>
          <Field label="Answered by (customer or consultant)">
            <input
              value={answer.responseBy}
              onChange={(e) => setAnswer({ ...answer, responseBy: e.target.value })}
            />
          </Field>
          <Field
            label={
              answer.status === 'approved' || answer.status === 'approved_as_noted'
                ? "The customer's reply (stamped drawing, letter or email)"
                : "The customer's reply, if on paper"
            }
          >
            <select
              value={answer.documentId}
              onChange={(e) => setAnswer({ ...answer, documentId: e.target.value })}
            >
              {fileOptions}
            </select>
          </Field>
          <Field label="Their comments" wide>
            <textarea
              rows={2}
              value={answer.note}
              onChange={(e) => setAnswer({ ...answer, note: e.target.value })}
            />
          </Field>
          <div className="buttons">
            <button
              className="primary"
              disabled={
                action.busy ||
                (['approved', 'approved_as_noted'].includes(answer.status) && !answer.documentId) ||
                (answer.status !== 'approved' && !answer.note.trim())
              }
              onClick={async () => {
                const ok = await call(`/projects/submittals/${answer.id}/answer`, {
                  status: answer.status,
                  respondedOn: answer.respondedOn || null,
                  responseBy: answer.responseBy.trim() || null,
                  note: answer.note.trim() || null,
                  documentId: answer.documentId || null,
                });
                if (ok) setAnswer(null);
              }}
            >
              Record answer
            </button>
            <button onClick={() => void docs.reload()}>Refresh files</button>
            <button onClick={() => setAnswer(null)}>Cancel</button>
          </div>
        </div>
      )}
      {edit && !create && !send && !answer && (
        <button onClick={() => setCreate({ kind: 'shop_drawing', title: '', productId: '' })}>
          New submittal
        </button>
      )}
      {create && (
        <div className="grid">
          <Field label="Type">
            <select
              value={create.kind}
              onChange={(e) => setCreate({ ...create, kind: e.target.value })}
            >
              {Object.entries(SUBMITTAL_KINDS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Title">
            <input
              value={create.title}
              placeholder="e.g. Shop drawings, main LED screen"
              onChange={(e) => setCreate({ ...create, title: e.target.value })}
            />
          </Field>
          <Field label="For product">
            <select
              value={create.productId}
              onChange={(e) => setCreate({ ...create, productId: e.target.value })}
            >
              <option value="">The whole project</option>
              {r.products.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.sku} · {x.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy || !create.title.trim()}
              onClick={async () => {
                const ok = await call(`/projects/${p.id}/submittals`, {
                  kind: create.kind,
                  title: create.title.trim(),
                  productId: create.productId || null,
                });
                if (ok) setCreate(null);
              }}
            >
              Add to the register
            </button>
            <button onClick={() => setCreate(null)}>Cancel</button>
          </div>
        </div>
      )}
      <ErrorText error={action.error} />
    </Card>
  );
}

/** One item a draft variation adds or omits (PRJ-2). */
interface ItemChange {
  kind: 'omit' | 'more' | 'new';
  orderLineId: string;
  productId: string;
  description: string;
  quantity: string;
  unitPrice: string;
  unitCost: string;
}
const itemChangeReady = (l: ItemChange) =>
  Number(l.quantity) > 0 &&
  (l.kind === 'new'
    ? // A described item needs its cost; a product's comes from the item master.
      (l.productId ? true : !!l.description.trim() && !!l.unitCost) && !!l.unitPrice
    : !!l.orderLineId);
const itemChangeBody = (l: ItemChange) =>
  l.kind === 'new'
    ? {
        productId: l.productId || null,
        description: l.description.trim() || null,
        quantityChange: l.quantity,
        unitPrice: l.unitPrice,
        unitCost: l.unitCost || null,
      }
    : {
        salesOrderLineId: l.orderLineId,
        quantityChange: l.kind === 'omit' ? `-${l.quantity}` : l.quantity,
        ...(l.kind === 'more' && l.unitPrice && { unitPrice: l.unitPrice }),
        ...(l.kind === 'more' && l.unitCost && { unitCost: l.unitCost }),
      };
const itemsTotal = (lines: ItemChange[], orderLines: OrderLine[]) =>
  lines.reduce((sum, l) => {
    const ol = orderLines.find((o) => o.id === l.orderLineId);
    const price = Number(
      l.kind === 'omit' ? (ol?.unit_price ?? 0) : l.unitPrice || ol?.unit_price || 0,
    );
    return sum + (l.kind === 'omit' ? -1 : 1) * Number(l.quantity || 0) * price;
  }, 0);

function ItemChanges({
  lines,
  orderLines,
  products,
  onChange,
}: {
  lines: ItemChange[];
  orderLines: OrderLine[];
  products: { id: string; sku: string; name: string }[];
  onChange: (lines: ItemChange[]) => void;
}) {
  const set = (i: number, patch: Partial<ItemChange>) =>
    onChange(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <div style={{ gridColumn: '1 / -1' }}>
      <div className="muted small">
        Items that change: an omission takes from an order line (credited at the order price), an
        addition becomes a new order line. Leave this empty for a lump sum (extra site days, a
        design change fee).
      </div>
      {lines.length > 0 && (
        <table className="lines">
          <thead>
            <tr>
              <th>Change</th>
              <th>Item</th>
              <th className="num">Quantity</th>
              <th className="num">Price per unit</th>
              <th className="num">Cost per unit</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => {
              const ol = orderLines.find((o) => o.id === l.orderLineId);
              return (
                <tr key={i}>
                  <td>
                    <select
                      aria-label="Change"
                      value={l.kind}
                      onChange={(e) =>
                        set(i, { kind: e.target.value as ItemChange['kind'], unitPrice: '' })
                      }
                    >
                      <option value="omit">Omit from the order</option>
                      <option value="more">More of an order line</option>
                      <option value="new">New item</option>
                    </select>
                  </td>
                  <td>
                    {l.kind === 'new' ? (
                      <>
                        <select
                          aria-label="Product"
                          value={l.productId}
                          onChange={(e) => set(i, { productId: e.target.value })}
                        >
                          <option value="">No product (describe it)</option>
                          {products.map((x) => (
                            <option key={x.id} value={x.id}>
                              {x.sku} · {x.name}
                            </option>
                          ))}
                        </select>
                        {!l.productId && (
                          <input
                            aria-label="Description"
                            placeholder="Description"
                            value={l.description}
                            onChange={(e) => set(i, { description: e.target.value })}
                          />
                        )}
                      </>
                    ) : (
                      <select
                        aria-label="Order line"
                        value={l.orderLineId}
                        onChange={(e) => set(i, { orderLineId: e.target.value })}
                      >
                        <option value="">Choose an order line…</option>
                        {orderLines.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.line_no} · {o.model ?? o.description} · {plain(o.quantity)} {o.uom}
                            {Number(o.delivered_qty) > 0
                              ? ` (${plain(o.delivered_qty)} delivered)`
                              : ''}
                          </option>
                        ))}
                      </select>
                    )}
                  </td>
                  <td className="num">
                    <input
                      aria-label="Quantity"
                      inputMode="decimal"
                      value={l.quantity}
                      onChange={(e) => set(i, { quantity: e.target.value })}
                    />
                  </td>
                  <td className="num">
                    {l.kind === 'omit' ? (
                      money(ol?.unit_price)
                    ) : (
                      <input
                        aria-label="Price per unit"
                        inputMode="decimal"
                        placeholder={l.kind === 'more' ? (ol?.unit_price ?? '') : ''}
                        value={l.unitPrice}
                        onChange={(e) => set(i, { unitPrice: e.target.value })}
                      />
                    )}
                  </td>
                  <td className="num">
                    {l.kind === 'omit' ? (
                      <span className="muted small">order cost</span>
                    ) : (
                      <input
                        aria-label="Cost per unit"
                        inputMode="decimal"
                        placeholder={l.kind === 'new' && l.productId ? 'item master' : ''}
                        value={l.unitCost}
                        onChange={(e) => set(i, { unitCost: e.target.value })}
                      />
                    )}
                  </td>
                  <td>
                    <button
                      className="link"
                      onClick={() => onChange(lines.filter((_, j) => j !== i))}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <button
        onClick={() =>
          onChange([
            ...lines,
            {
              kind: orderLines.length ? 'omit' : 'new',
              orderLineId: '',
              productId: '',
              description: '',
              quantity: '1',
              unitPrice: '',
              unitCost: '',
            },
          ])
        }
      >
        Add an item change
      </button>
    </div>
  );
}

/** Variation orders (G9): numbered changes after the order, approved like a quote. */
function VariationsCard({
  project: p,
  canManage,
  onSaved,
}: {
  project: Project;
  canManage: boolean;
  onSaved: (p?: Project) => Promise<void>;
}) {
  const action = useAction();
  const [form, setForm] = useState<null | {
    title: string;
    priceChange: string;
    costChange: string;
    customerReference: string;
    customerDocumentId: string;
    lines: ItemChange[];
  }>(null);
  const docs = useApi<{ id: string; file_name: string; category: string | null }[]>(
    form ? `/documents?entityType=project&entityId=${p.id}` : null,
  );
  const products = useProducts(!!form);
  const orderLines = (p.order_lines ?? []).filter((l) => Number(l.quantity) > 0);
  const live = ['active', 'on_hold'].includes(p.status);
  const list = p.variations ?? [];
  if (!list.length && !(canManage && live)) return null;
  const approved = list
    .filter((v) => v.status === 'approved')
    .reduce((t, v) => t + Number(v.price_change), 0);
  return (
    <Card title="Variation orders">
      <p className="muted small">
        A change after the order needs the customer&apos;s written instruction and the same approval
        as a quotation. Once approved it adds to the budget and contract, an addition gets its own
        milestone to invoice, and the items it adds or omits change the sales order (so production,
        delivery and invoicing follow).
      </p>
      {list.length > 0 && (
        <table className="lines">
          <thead>
            <tr>
              <th>Number</th>
              <th>Change</th>
              <th className="num">Price</th>
              <th className="num">Cost</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((v) => (
              <tr key={v.id}>
                <td>{v.number}</td>
                <td>
                  {v.title}
                  {v.customer_reference && (
                    <span className="muted small"> · {v.customer_reference}</span>
                  )}
                  {v.lines?.length > 0 && (
                    <ul className="muted small">
                      {v.lines.map((l) => (
                        <li key={l.id}>
                          {Number(l.quantity_change) > 0 ? '+' : '−'}
                          {plain(String(Math.abs(Number(l.quantity_change))))} {l.uom} ·{' '}
                          {l.product_sku ?? l.model ?? l.description}
                          {l.order_line_no
                            ? ` (order line ${l.order_line_no})`
                            : ' (new line)'} @ {money(l.unit_price)}
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
                <td className="num">{money(v.price_change)}</td>
                <td className="num">{money(v.cost_change)}</td>
                <td>
                  <Status value={v.status} />
                </td>
                <td>
                  {canManage && ['draft', 'rejected'].includes(v.status) && (
                    <>
                      <button
                        className="link"
                        disabled={action.busy || !v.customer_document_id}
                        title={
                          v.customer_document_id
                            ? undefined
                            : "Attach the customer's instruction first"
                        }
                        onClick={() =>
                          action.run(async () => {
                            await post(`/projects/variations/${v.id}/submit`);
                            await onSaved();
                          })
                        }
                      >
                        Submit for approval
                      </button>{' '}
                      <button
                        className="link"
                        disabled={action.busy}
                        onClick={() =>
                          action.run(async () => {
                            await post(`/projects/variations/${v.id}/cancel`);
                            await onSaved();
                          })
                        }
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={2}>Approved variations</td>
              <td className="num">{money(String(approved))}</td>
              <td colSpan={3} />
            </tr>
          </tfoot>
        </table>
      )}
      {canManage && live && !form && (
        <button
          onClick={() =>
            setForm({
              title: '',
              priceChange: '',
              costChange: '',
              customerReference: '',
              customerDocumentId: '',
              lines: [],
            })
          }
        >
          New variation
        </button>
      )}
      {form && (
        <div className="grid">
          <Field label="What changes">
            <input
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
          </Field>
          {form.lines.length === 0 ? (
            <>
              <Field label="Price change, AED ex VAT (negative for an omission)">
                <input
                  value={form.priceChange}
                  onChange={(e) => setForm({ ...form, priceChange: e.target.value })}
                />
              </Field>
              <Field label="Cost change, AED">
                <input
                  value={form.costChange}
                  onChange={(e) => setForm({ ...form, costChange: e.target.value })}
                />
              </Field>
            </>
          ) : (
            <Field label="Price change, ex VAT (from the items)">
              <input readOnly value={money(String(itemsTotal(form.lines, orderLines)))} />
            </Field>
          )}
          <ItemChanges
            lines={form.lines}
            orderLines={orderLines}
            products={products}
            onChange={(lines) => setForm({ ...form, lines })}
          />
          <Field label="Customer reference (letter, email, VO no.)">
            <input
              value={form.customerReference}
              onChange={(e) => setForm({ ...form, customerReference: e.target.value })}
            />
          </Field>
          <Field label="Customer's instruction (filed on the project)">
            <select
              value={form.customerDocumentId}
              onChange={(e) => setForm({ ...form, customerDocumentId: e.target.value })}
            >
              <option value="">Attach later…</option>
              {(docs.data ?? []).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.file_name}
                </option>
              ))}
            </select>
          </Field>
          <div className="buttons">
            <button
              className="primary"
              disabled={
                action.busy ||
                !form.title.trim() ||
                (form.lines.length === 0 && !form.priceChange.trim()) ||
                form.lines.some((l) => !itemChangeReady(l))
              }
              onClick={() =>
                action.run(async () => {
                  await post(`/projects/${p.id}/variations`, {
                    title: form.title.trim(),
                    ...(form.lines.length
                      ? { lines: form.lines.map(itemChangeBody) }
                      : {
                          priceChange: form.priceChange.trim(),
                          costChange: form.costChange.trim() || '0',
                        }),
                    customerReference: form.customerReference.trim() || null,
                    customerDocumentId: form.customerDocumentId || null,
                  });
                  setForm(null);
                  await onSaved();
                })
              }
            >
              Save draft
            </button>
            <button onClick={() => void docs.reload()}>Refresh files</button>
            <button onClick={() => setForm(null)}>Cancel</button>
          </div>
        </div>
      )}
      <ErrorText error={action.error} />
    </Card>
  );
}

/** Retention (G9): the share of each milestone invoice the customer holds until the DLP ends. */
function RetentionCard({
  project: p,
  canManage,
  canInvoice,
  onSaved,
}: {
  project: Project;
  canManage: boolean;
  canInvoice: boolean;
  onSaved: (p?: Project) => Promise<void>;
}) {
  const action = useAction();
  const [pctText, setPct] = useState(String(Number(p.retention_pct ?? 0)));
  const held = Number(p.retention?.held ?? 0);
  const released = Number(p.retention?.released ?? 0);
  const anyInvoice = Number(p.documents.money?.invoiced ?? 0) > 0;
  if (!canManage && !held && !released && !Number(p.retention_pct)) return null;
  return (
    <Card title="Retention">
      <p className="muted small">
        Off unless the contract has it (typically 5–10%). It is set before the first invoice and
        held back from each milestone invoice as a separate receivable, then released when the DLP
        ends or the final acceptance certificate is filed.
      </p>
      <dl className="facts">
        <dt>Retention</dt>
        <dd>
          {canManage && !anyInvoice && ['draft', 'active', 'on_hold'].includes(p.status) ? (
            <span className="buttons">
              <input className="narrow" value={pctText} onChange={(e) => setPct(e.target.value)} />%
              <button
                disabled={action.busy || Number(pctText) === Number(p.retention_pct)}
                onClick={() =>
                  action.run(async () =>
                    onSaved(
                      await api<Project>(`/projects/${p.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ retentionPct: pctText.trim() || '0' }),
                      }),
                    ),
                  )
                }
              >
                Save
              </button>
            </span>
          ) : (
            pct(p.retention_pct)
          )}
        </dd>
        <dt>Held by the customer</dt>
        <dd>{money(String(held), 'AED')}</dd>
        <dt>Released</dt>
        <dd>{money(String(released), 'AED')}</dd>
      </dl>
      {canInvoice && held > 0 && (
        <button
          disabled={action.busy}
          onClick={() => {
            if (!window.confirm('Release the retention? It becomes due from the customer.')) return;
            void action.run(async () => {
              await post(`/finance/projects/${p.id}/release-retention`);
              await onSaved();
            });
          }}
        >
          Release retention
        </button>
      )}
      <ErrorText error={action.error} />
    </Card>
  );
}
