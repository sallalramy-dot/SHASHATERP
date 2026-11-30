import { useState } from 'react';
import { RecordTimeline } from './Timeline';
import { api } from './api';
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
  post,
  Status,
  useAction,
  useApi,
} from './ui';
import { currentUserId } from './api';
import { DataTable, type Column } from './DataTable';
import { t } from './i18n';
import { Icon } from './icons';

interface TicketRow {
  id: string;
  number: string;
  subject: string;
  customer_name: string;
  asset_number: string | null;
  serial_no: string | null;
  priority: string;
  status: string;
  coverage: string;
  assigned_to_name: string | null;
  response_due: string | null;
  resolution_due: string | null;
  response_breached: boolean;
  resolution_breached: boolean;
}
interface Ticket extends TicketRow {
  description: string | null;
  resolution: string | null;
  first_response_at: string | null;
  customer: { id: string; name: string };
  asset: {
    id: string;
    number: string;
    serial_no: string | null;
    warranty_end: string | null;
  } | null;
  notes: {
    id: string;
    author_name: string | null;
    body: string;
    customer_visible: boolean;
    created_at: string;
  }[];
  visits: {
    id: string;
    engineer_name: string | null;
    scheduled_start: string;
    status: string;
    labour_hours: string;
    work_done: string | null;
  }[];
  parts: {
    id: string;
    sku: string;
    product_name: string;
    quantity: string;
    value: string;
    chargeable: boolean;
  }[];
  rmas: { id: string; number: string; status: string; resolution: string }[];
  invoice: { id: string; number: string; status: string; total: string } | null;
}

const dt = (v: string | null) =>
  v ? new Date(v).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '–';

export function TicketList({ canManage }: { canManage: boolean }) {
  const [adding, setAdding] = useState(false);
  const list = useApi<TicketRow[]>('/service/tickets');
  const columns: Column<TicketRow>[] = [
    { key: 'number', label: t('No.'), value: (r) => r.number },
    {
      key: 'customer',
      label: t('Customer / unit'),
      value: (r) => r.customer_name,
      facet: true,
      render: (r) => (
        <>
          {r.customer_name}
          {r.serial_no && <div className="muted">S/N {r.serial_no}</div>}
        </>
      ),
    },
    { key: 'subject', label: t('Subject'), value: (r) => r.subject },
    { key: 'priority', label: t('Priority'), value: (r) => r.priority, facet: true },
    { key: 'coverage', label: t('Cover'), value: (r) => labelOf(r.coverage), facet: true },
    { key: 'assigned', label: t('Assigned'), value: (r) => r.assigned_to_name ?? '', facet: true },
    {
      key: 'due',
      label: t('Resolve by'),
      value: (r) => r.resolution_due,
      kind: 'date',
      render: (r) => (
        <span className={r.resolution_breached ? 'bad-text' : ''}>{dt(r.resolution_due)}</span>
      ),
    },
    {
      key: 'sla',
      label: t('SLA'),
      value: (r) =>
        r.response_breached || r.resolution_breached ? t('Breached') : t('Within SLA'),
      facet: true,
      hidden: true,
    },
    {
      key: 'status',
      label: t('Status'),
      value: (r) => r.status,
      kind: 'status',
      facet: true,
      render: (r) => (
        <>
          <Status value={r.status} />
          {(r.response_breached || r.resolution_breached) && <Status value="sla_breached" />}
        </>
      ),
    },
  ];
  const OPEN = ['new', 'assigned', 'in_progress', 'waiting_customer', 'waiting_parts'];
  return (
    <DataTable
      listKey="service-tickets"
      title={t('Service tickets')}
      rows={list.data}
      error={list.error}
      columns={columns}
      rowKey={(r) => r.id}
      onOpen={(r) => go(`/service-tickets/${r.id}`)}
      userId={currentUserId() ?? undefined}
      presets={[
        { name: 'Open', state: { filters: { status: OPEN } } },
        { name: 'SLA breached', state: { filters: { sla: [t('Breached')], status: OPEN } } },
        { name: 'By engineer', state: { group: 'assigned', filters: { status: OPEN } } },
      ]}
      empty={t('No tickets.')}
      actions={
        <button className="primary" onClick={() => setAdding(true)}>
          <Icon name="plus" size={16} /> {t('New ticket')}
        </button>
      }
      intro={adding && <NewTicket canAssign={canManage} onCancel={() => setAdding(false)} />}
    />
  );
}

function NewTicket({ canAssign, onCancel }: { canAssign: boolean; onCancel: () => void }) {
  const customers = useApi<{ id: string; code: string; name: string }[]>('/customers').data;
  const [f, setF] = useState({
    serialNo: '',
    customerId: '',
    subject: '',
    description: '',
    priority: 'P3',
    channel: 'phone',
    contactName: '',
    contactPhone: '',
  });
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title="New ticket">
      <div className="grid">
        <Field label="Serial number (finds the unit and warranty)">
          <input value={f.serialNo} onChange={set('serialNo')} />
        </Field>
        <Field label="or customer">
          <select value={f.customerId} onChange={set('customerId')}>
            <option value="">–</option>
            {customers?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code} {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Priority">
          <select value={f.priority} onChange={set('priority')}>
            <option value="P1">P1 – site down</option>
            <option value="P2">P2 – major</option>
            <option value="P3">P3 – minor</option>
            <option value="P4">P4 – question</option>
          </select>
        </Field>
        <Field label="Channel">
          <select value={f.channel} onChange={set('channel')}>
            {['phone', 'email', 'whatsapp', 'site', 'portal', 'other'].map((c) => (
              <option key={c} value={c}>
                {labelOf(c)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Subject" wide>
          <input value={f.subject} onChange={set('subject')} />
        </Field>
        <Field label="Description" wide>
          <textarea rows={3} value={f.description} onChange={set('description')} />
        </Field>
        <Field label="Contact">
          <input value={f.contactName} onChange={set('contactName')} />
        </Field>
        <Field label="Phone">
          <input value={f.contactPhone} onChange={set('contactPhone')} />
        </Field>
      </div>
      {!canAssign && <p className="muted">The service manager assigns the ticket.</p>}
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || f.subject.length < 3 || (!f.serialNo && !f.customerId)}
          onClick={() =>
            action.run(async () => {
              const t = await post<{ id: string }>('/service/tickets', {
                ...f,
                serialNo: f.serialNo || null,
                customerId: f.customerId || null,
                description: f.description || null,
                contactName: f.contactName || null,
                contactPhone: f.contactPhone || null,
              });
              go(`/service-tickets/${t.id}`);
            })
          }
        >
          Open ticket
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </Card>
  );
}

export function TicketPage({
  id,
  canManage,
  canRma,
}: {
  id: string;
  canManage: boolean;
  canRma: boolean;
}) {
  const t = useApi<Ticket>(`/service/tickets/${id}`);
  const action = useAction();
  const [note, setNote] = useState('');
  const [visible, setVisible] = useState(false);
  const [resolution, setResolution] = useState('');
  if (!t.data) return <ErrorText error={t.error} />;
  const d = t.data;
  const open = !['resolved', 'closed', 'cancelled'].includes(d.status);
  const patch = (body: object) =>
    action.run(() =>
      api(`/service/tickets/${id}`, { method: 'PATCH', body: JSON.stringify(body) }).then(t.reload),
    );
  return (
    <section>
      <div className="toolbar">
        <h2>
          {d.number}: {d.subject}
        </h2>
        <Status value={d.status} />
        <span className="grow" />
        {open && (
          <button onClick={() => patch({ status: 'waiting_parts' })}>Waiting for parts</button>
        )}
        {open && (
          <button onClick={() => patch({ status: 'waiting_customer' })}>
            Waiting for customer
          </button>
        )}
        {canManage && d.status === 'resolved' && (
          <button onClick={() => patch({ status: 'closed' })}>Close</button>
        )}
        {canManage && d.coverage === 'chargeable' && !d.invoice && (
          <button
            onClick={() => {
              const rate = window.prompt('Labour rate (AED per hour)', '250');
              if (rate)
                void action.run(() =>
                  post(`/service/tickets/${id}/invoice`, { labourRate: rate }).then(t.reload),
                );
            }}
          >
            Draft invoice
          </button>
        )}
        {canRma && open && (
          <button
            onClick={() =>
              action.run(async () => {
                const reason = window.prompt('Why is the unit coming back?');
                if (!reason) return;
                const r = await post<{ id: string }>('/service/rmas', {
                  ticketId: id,
                  reason,
                  resolution: 'repair',
                });
                go(`/rmas/${r.id}`);
              })
            }
          >
            Return (RMA)
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      <div className="cols">
        <Card title="Customer and unit">
          <dl>
            <dt>Customer</dt>
            <dd>{d.customer.name}</dd>
            <dt>Unit</dt>
            <dd>
              {d.asset ? (
                <Link
                  to={`/installed-base/${d.asset.id}`}
                >{`${d.asset.number} S/N ${d.asset.serial_no ?? '–'}`}</Link>
              ) : (
                '–'
              )}
            </dd>
            <dt>Cover</dt>
            <dd>
              {labelOf(d.coverage)}{' '}
              {d.asset?.warranty_end && (
                <span className="muted">(warranty to {date(d.asset.warranty_end)})</span>
              )}
            </dd>
            <dt>Priority</dt>
            <dd>{d.priority}</dd>
            <dt>Engineer</dt>
            <dd>{d.assigned_to_name ?? '–'}</dd>
          </dl>
        </Card>
        <Card title="SLA">
          <dl>
            <dt>Respond by</dt>
            <dd className={d.response_breached ? 'error' : ''}>{dt(d.response_due)}</dd>
            <dt>First response</dt>
            <dd>{dt(d.first_response_at)}</dd>
            <dt>Resolve by</dt>
            <dd className={d.resolution_breached ? 'error' : ''}>{dt(d.resolution_due)}</dd>
          </dl>
        </Card>
      </div>
      {d.description && <Card title="Description">{d.description}</Card>}
      <Card title="Notes">
        <ul className="plain">
          {d.notes.map((n) => (
            <li key={n.id}>
              <strong>{n.author_name}</strong>{' '}
              <span className="muted">
                {dt(n.created_at)}
                {n.customer_visible ? ' · to customer' : ''}
              </span>
              <div>{n.body}</div>
            </li>
          ))}
        </ul>
        {open && (
          <div className="buttons">
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Add a note"
              style={{ flex: 1 }}
            />
            <label>
              <input
                type="checkbox"
                checked={visible}
                onChange={(e) => setVisible(e.target.checked)}
              />{' '}
              Reply to customer
            </label>
            <button
              disabled={!note}
              onClick={() =>
                action.run(() =>
                  post(`/service/tickets/${id}/notes`, {
                    body: note,
                    customerVisible: visible,
                  }).then(() => {
                    setNote('');
                    return t.reload();
                  }),
                )
              }
            >
              Add
            </button>
          </div>
        )}
      </Card>
      <Card title="Visits">
        <table>
          <tbody>
            {d.visits.map((v) => (
              <tr key={v.id}>
                <td>{dt(v.scheduled_start)}</td>
                <td>{v.engineer_name}</td>
                <td>
                  <Status value={v.status} />
                </td>
                <td>{Number(v.labour_hours) ? `${Number(v.labour_hours)} h` : ''}</td>
                <td>{v.work_done}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {!!d.parts.length && (
        <Card title="Parts used">
          <table>
            <tbody>
              {d.parts.map((p) => (
                <tr key={p.id}>
                  <td>{p.sku}</td>
                  <td>{p.product_name}</td>
                  <td className="num">{Number(p.quantity)}</td>
                  <td>{p.chargeable ? 'Chargeable' : 'Warranty'}</td>
                  <td className="num">{money(p.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {d.rmas.map((r) => (
        <p key={r.id}>
          <Link to={`/rmas/${r.id}`}>{r.number}</Link> {labelOf(r.resolution)}{' '}
          <Status value={r.status} />
        </p>
      ))}
      {d.invoice && (
        <p>
          Invoice <Link to={`/invoices/${d.invoice.id}`}>{d.invoice.number}</Link>{' '}
          {money(d.invoice.total)} <Status value={d.invoice.status} />
        </p>
      )}
      {open && (
        <Card title="Resolve">
          <textarea
            rows={2}
            value={resolution}
            onChange={(e) => setResolution(e.target.value)}
            style={{ width: '100%' }}
          />
          <button
            className="primary"
            disabled={!resolution}
            onClick={() => patch({ status: 'resolved', resolution })}
          >
            Mark resolved
          </button>
        </Card>
      )}
      <RecordTimeline entityType="service_ticket" entityId={id} />
    </section>
  );
}

export function InstalledBase({ canManage }: { canManage: boolean }) {
  const [search, setSearch] = useState('');
  const [warranty, setWarranty] = useState('');
  const qs = new URLSearchParams({ ...(search && { search }), ...(warranty && { warranty }) });
  const list = useApi<
    {
      id: string;
      number: string;
      customer_name: string;
      sku: string;
      product_name: string;
      serial_no: string | null;
      quantity: string;
      site_name: string | null;
      warranty_end: string | null;
      extended_warranty_end: string | null;
      coverage_today: string;
      status: string;
      sales_order_number: string | null;
    }[]
  >(`/service/assets?${qs}`);
  const orders = useApi<{ id: string; number: string; project_name: string }[]>(
    canManage ? '/sales-orders' : null,
  ).data;
  const [so, setSo] = useState('');
  const action = useAction();
  return (
    <section>
      <div className="toolbar">
        <h2>Installed base</h2>
        <input
          placeholder="Serial, customer, SKU"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select value={warranty} onChange={(e) => setWarranty(e.target.value)}>
          <option value="">Any warranty</option>
          <option value="active">In warranty</option>
          <option value="expiring">Expiring in 2 months</option>
          <option value="expired">Out of warranty</option>
        </select>
        <span className="grow" />
        {canManage && (
          <>
            <select value={so} onChange={(e) => setSo(e.target.value)}>
              <option value="">Register a sales order's deliveries…</option>
              {orders?.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.number} {o.project_name}
                </option>
              ))}
            </select>
            <button
              disabled={!so || action.busy}
              onClick={() =>
                action.run(() => post(`/service/assets/from-sales-order/${so}`).then(list.reload))
              }
            >
              Register
            </button>
          </>
        )}
      </div>
      <ErrorText error={list.error ?? action.error} />
      <table>
        <thead>
          <tr>
            <th>No.</th>
            <th>Customer</th>
            <th>Product</th>
            <th>Serial</th>
            <th>Site</th>
            <th>Warranty to</th>
            <th>Cover today</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((a) => (
            <tr key={a.id} className="click" onClick={() => go(`/installed-base/${a.id}`)}>
              <td>{a.number}</td>
              <td>{a.customer_name}</td>
              <td>
                {a.sku}
                <div className="muted">{a.product_name}</div>
              </td>
              <td>{a.serial_no ?? `× ${Number(a.quantity)}`}</td>
              <td>{a.site_name ?? '–'}</td>
              <td>{date(a.extended_warranty_end ?? a.warranty_end)}</td>
              <td>{labelOf(a.coverage_today)}</td>
              <td>
                <Status value={a.status} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function AssetPage({ id }: { id: string }) {
  const a = useApi<{
    number: string;
    serial_no: string | null;
    status: string;
    warranty_start: string | null;
    warranty_end: string | null;
    extended_warranty_end: string | null;
    coverage_today: string;
    site_name: string | null;
    notes: string | null;
    tickets: { id: string; number: string; subject: string; status: string; created_at: string }[];
    rmas: { id: string; number: string; status: string; outcome: string | null }[];
  }>(`/service/assets/${id}`);
  if (!a.data) return <ErrorText error={a.error} />;
  const d = a.data;
  return (
    <section>
      <div className="toolbar">
        <h2>
          {d.number} {d.serial_no && `S/N ${d.serial_no}`}
        </h2>
        <Status value={d.status} />
      </div>
      <Card title="Warranty">
        <dl>
          <dt>From</dt>
          <dd>{date(d.warranty_start)}</dd>
          <dt>To</dt>
          <dd>{date(d.warranty_end)}</dd>
          <dt>Extended to</dt>
          <dd>{date(d.extended_warranty_end)}</dd>
          <dt>Cover today</dt>
          <dd>{labelOf(d.coverage_today)}</dd>
        </dl>
        {d.notes && <p className="muted">{d.notes}</p>}
      </Card>
      <Card title="History">
        <ul className="plain">
          {d.tickets.map((t) => (
            <li key={t.id}>
              <Link to={`/service-tickets/${t.id}`}>{t.number}</Link> {t.subject}{' '}
              <Status value={t.status} /> <span className="muted">{date(t.created_at)}</span>
            </li>
          ))}
          {d.rmas.map((r) => (
            <li key={r.id}>
              <Link to={`/rmas/${r.id}`}>{r.number}</Link> <Status value={r.status} />{' '}
              {r.outcome && labelOf(r.outcome)}
            </li>
          ))}
        </ul>
      </Card>
    </section>
  );
}

export function RmaList() {
  const list = useApi<
    {
      id: string;
      number: string;
      customer_name: string;
      sku: string;
      serial_no: string | null;
      resolution: string;
      coverage: string;
      estimated_value: string;
      status: string;
      outcome: string | null;
    }[]
  >('/service/rmas');
  return (
    <section>
      <h2>Returns (RMA)</h2>
      <ErrorText error={list.error} />
      <table>
        <thead>
          <tr>
            <th>No.</th>
            <th>Customer</th>
            <th>Unit</th>
            <th>Resolution</th>
            <th>Cover</th>
            <th className="num">Value</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((r) => (
            <tr key={r.id} className="click" onClick={() => go(`/rmas/${r.id}`)}>
              <td>{r.number}</td>
              <td>{r.customer_name}</td>
              <td>
                {r.sku} {r.serial_no}
              </td>
              <td>{labelOf(r.resolution)}</td>
              <td>{labelOf(r.coverage)}</td>
              <td className="num">{money(r.estimated_value)}</td>
              <td>
                <Status value={r.status} />{' '}
                {r.outcome && <span className="muted">{labelOf(r.outcome)}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function RmaPage({ id, canManage }: { id: string; canManage: boolean }) {
  const r = useApi<{
    number: string;
    status: string;
    reason: string;
    resolution: string;
    coverage: string;
    estimated_value: string;
    serial_no: string | null;
    outcome: string | null;
    received_on: string | null;
    custody_location: string | null;
    repairs: {
      id: string;
      diagnosis: string;
      result: string;
      completed_on: string;
      technician_name: string | null;
    }[];
    approval: ApprovalSummary | null;
  }>(`/service/rmas/${id}`);
  const action = useAction();
  const [diagnosis, setDiagnosis] = useState('');
  if (!r.data) return <ErrorText error={r.error} />;
  const d = r.data;
  const act = (path: string, body: object = {}) =>
    action.run(() => post(`/service/rmas/${id}/${path}`, body).then(r.reload));
  const today = new Date().toISOString().slice(0, 10);
  return (
    <section>
      <div className="toolbar">
        <h2>{d.number}</h2>
        <Status value={d.status} />
        <span className="grow" />
        {canManage && ['draft', 'rejected'].includes(d.status) && (
          <button className="primary" onClick={() => act('submit')}>
            Submit for approval
          </button>
        )}
        {canManage && d.status === 'approved' && (
          <button onClick={() => act('receive', { receivedOn: today })}>Unit received</button>
        )}
        {canManage && ['received', 'in_repair'].includes(d.status) && d.resolution === 'repair' && (
          <button onClick={() => act('complete', { outcome: 'repaired', shippedBackOn: today })}>
            Repaired and returned
          </button>
        )}
        {canManage && ['completed', 'rejected'].includes(d.status) && (
          <button onClick={() => act('close')}>Close</button>
        )}
      </div>
      <ErrorText error={action.error} />
      <Card
        title={`${labelOf(d.resolution)} · ${labelOf(d.coverage)} · ${money(d.estimated_value, 'AED')}`}
      >
        <p>{d.reason}</p>
        <dl>
          <dt>Serial</dt>
          <dd>{d.serial_no ?? '–'}</dd>
          <dt>Received</dt>
          <dd>
            {date(d.received_on)}{' '}
            {d.custody_location && (
              <span className="muted">({d.custody_location}, customer-owned, off the books)</span>
            )}
          </dd>
          <dt>Outcome</dt>
          <dd>{d.outcome ? labelOf(d.outcome) : '–'}</dd>
        </dl>
      </Card>
      <Card title="Repair log">
        <ul className="plain">
          {d.repairs.map((x) => (
            <li key={x.id}>
              {date(x.completed_on)} {x.technician_name}: {x.diagnosis} <Status value={x.result} />
            </li>
          ))}
        </ul>
        {canManage && ['received', 'in_repair'].includes(d.status) && (
          <div className="buttons">
            <input
              value={diagnosis}
              onChange={(e) => setDiagnosis(e.target.value)}
              placeholder="Diagnosis"
              style={{ flex: 1 }}
            />
            <button
              disabled={diagnosis.length < 3}
              onClick={() =>
                act('repairs', {
                  diagnosis,
                  result: 'repaired',
                  testPassed: true,
                  completedOn: today,
                })
              }
            >
              Log repair
            </button>
          </div>
        )}
      </Card>
      <ApprovalCard
        approval={d.approval}
        note="Replacements and credits need the approval as it stands; changing the resolution or value asks again."
      />
    </section>
  );
}

export function SlaReportPage() {
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(`${today.slice(0, 7)}-01`);
  const [to, setTo] = useState(today);
  const r = useApi<
    {
      priority: string;
      tickets: string;
      resolved: string;
      response_met_pct: number | null;
      resolution_met_pct: number | null;
      avg_response_hours: string | null;
      avg_resolution_hours: string | null;
      under_warranty: string;
    }[]
  >(`/service/reports/sla?from=${from}&to=${to}`);
  return (
    <section>
      <div className="toolbar">
        <h2>SLA performance</h2>
        <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      <ErrorText error={r.error} />
      <table>
        <thead>
          <tr>
            <th>Priority</th>
            <th className="num">Tickets</th>
            <th className="num">Resolved</th>
            <th className="num">Response met</th>
            <th className="num">Resolution met</th>
            <th className="num">Avg response h</th>
            <th className="num">Avg resolution h</th>
            <th className="num">Under warranty</th>
          </tr>
        </thead>
        <tbody>
          {r.data?.map((x) => (
            <tr key={x.priority}>
              <td>{x.priority}</td>
              <td className="num">{x.tickets}</td>
              <td className="num">{x.resolved}</td>
              <td className="num">{x.response_met_pct ?? '–'}%</td>
              <td className="num">{x.resolution_met_pct ?? '–'}%</td>
              <td className="num">{x.avg_response_hours ?? '–'}</td>
              <td className="num">{x.avg_resolution_hours ?? '–'}</td>
              <td className="num">{x.under_warranty}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
