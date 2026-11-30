import { useState } from 'react';
import { api } from './api';
import {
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

interface EquipmentRow {
  id: string;
  code: string;
  name: string;
  category: string;
  criticality: string;
  status: string;
  site_name: string | null;
  calibration_due: string | null;
  open_work_orders: string;
  meter_reading: string | null;
  meter_unit: string | null;
}
interface WorkOrder {
  id: string;
  number: string;
  kind: string;
  title: string;
  status: string;
  priority: string;
  due_date: string | null;
  equipment_code: string;
  equipment_name: string;
  assigned_to_name: string | null;
  downtime_hours: string;
  labour_hours: string;
  labour_cost: string;
  parts_cost: string;
}
interface WorkOrderFull extends WorkOrder {
  equipment_id: string;
  description: string | null;
  remedy: string | null;
  cause: string | null;
  completion_notes: string | null;
  checklist: { item: string; done?: boolean; note?: string | null }[];
  labour: {
    id: string;
    display_name: string | null;
    work_date: string;
    hours: string;
    cost: string;
  }[];
  parts: { id: string; sku: string; product_name: string; quantity: string; value: string }[];
  equipment: { code: string; name: string; status: string };
}

export function EquipmentList({ canManage }: { canManage: boolean }) {
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const { data, error, reload } = useApi<EquipmentRow[]>(
    `/maintenance/equipment${search ? `?search=${encodeURIComponent(search)}` : ''}`,
  );
  const [report, setReport] = useState<string | null>(null);
  const action = useAction();
  return (
    <section>
      <div className="toolbar">
        <h2>Equipment</h2>
        <input placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
        <span className="grow" />
        <button onClick={() => setReport(report ? null : 'open')}>Report a fault</button>
        {canManage && (
          <button
            disabled={action.busy}
            onClick={() => action.run(() => post('/maintenance/plans/generate').then(reload))}
          >
            Generate due work
          </button>
        )}
        {canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            New equipment
          </button>
        )}
      </div>
      <ErrorText error={error ?? action.error} />
      {report && <FaultReport equipment={data ?? []} onDone={() => setReport(null)} />}
      {adding && (
        <NewEquipment
          onDone={() => {
            setAdding(false);
            void reload();
          }}
        />
      )}
      <table>
        <thead>
          <tr>
            <th>Code</th>
            <th>Name</th>
            <th>Category</th>
            <th>Criticality</th>
            <th>Meter</th>
            <th>Calibration due</th>
            <th className="num">Open work</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((e) => (
            <tr key={e.id} className="click" onClick={() => go(`/equipment/${e.id}`)}>
              <td>{e.code}</td>
              <td>{e.name}</td>
              <td>{labelOf(e.category)}</td>
              <td>{e.criticality}</td>
              <td>{e.meter_reading ? `${Number(e.meter_reading)} ${e.meter_unit}` : '–'}</td>
              <td>{date(e.calibration_due)}</td>
              <td className="num">{e.open_work_orders}</td>
              <td>
                <Status value={e.status} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function FaultReport({ equipment, onDone }: { equipment: EquipmentRow[]; onDone: () => void }) {
  const [f, setF] = useState({ equipmentId: '', description: '', machineDown: false });
  const action = useAction();
  return (
    <Card title="Report a fault">
      <div className="grid">
        <Field label="Equipment">
          <select
            value={f.equipmentId}
            onChange={(e) => setF({ ...f, equipmentId: e.target.value })}
          >
            <option value="">–</option>
            {equipment.map((e) => (
              <option key={e.id} value={e.id}>
                {e.code} {e.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="What is wrong" wide>
          <input
            value={f.description}
            onChange={(e) => setF({ ...f, description: e.target.value })}
          />
        </Field>
        <Field label="It is down">
          <input
            type="checkbox"
            checked={f.machineDown}
            onChange={(e) => setF({ ...f, machineDown: e.target.checked })}
          />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.equipmentId || f.description.length < 3}
          onClick={() => action.run(() => post('/maintenance/requests', f).then(onDone))}
        >
          Send to maintenance
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </Card>
  );
}

function NewEquipment({ onDone }: { onDone: () => void }) {
  const [f, setF] = useState({
    code: '',
    name: '',
    category: 'machine',
    criticality: 'B',
    meterUnit: '',
    requiresCalibration: false,
  });
  const action = useAction();
  return (
    <Card title="New equipment">
      <div className="grid">
        <Field label="Code">
          <input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
        </Field>
        <Field label="Name" wide>
          <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="Category">
          <select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>
            {['machine', 'tool', 'instrument', 'vehicle', 'facility', 'it', 'other'].map((c) => (
              <option key={c} value={c}>
                {labelOf(c)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Criticality">
          <select
            value={f.criticality}
            onChange={(e) => setF({ ...f, criticality: e.target.value })}
          >
            <option>A</option>
            <option>B</option>
            <option>C</option>
          </select>
        </Field>
        <Field label="Meter unit (h, km…)">
          <input value={f.meterUnit} onChange={(e) => setF({ ...f, meterUnit: e.target.value })} />
        </Field>
        <Field label="Needs calibration">
          <input
            type="checkbox"
            checked={f.requiresCalibration}
            onChange={(e) => setF({ ...f, requiresCalibration: e.target.checked })}
          />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.code || !f.name}
          onClick={() =>
            action.run(() =>
              post('/maintenance/equipment', { ...f, meterUnit: f.meterUnit || null }).then(onDone),
            )
          }
        >
          Create
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </Card>
  );
}

export function EquipmentPage({
  id,
  canManage,
  canCalibrate,
}: {
  id: string;
  canManage: boolean;
  canCalibrate: boolean;
}) {
  const e = useApi<
    EquipmentRow & {
      plans: {
        id: string;
        title: string;
        kind: string;
        interval_days: number | null;
        interval_meter: string | null;
        next_due: string | null;
        next_due_meter: string | null;
        last_done: string | null;
      }[];
      work_orders: WorkOrder[];
      calibrations: {
        id: string;
        calibrated_on: string;
        valid_until: string | null;
        result: string;
        certificate_no: string | null;
      }[];
    }
  >(`/maintenance/equipment/${id}`);
  const [plan, setPlan] = useState(false);
  const [cal, setCal] = useState(false);
  if (!e.data) return <ErrorText error={e.error} />;
  const d = e.data;
  return (
    <section>
      <div className="toolbar">
        <h2>
          {d.code} {d.name}
        </h2>
        <Status value={d.status} />
        <span className="grow" />
        {canManage && <button onClick={() => setPlan(true)}>Add plan</button>}
        {canCalibrate && <button onClick={() => setCal(true)}>Record calibration</button>}
      </div>
      {plan && (
        <PlanForm
          equipmentId={id}
          onDone={() => {
            setPlan(false);
            void e.reload();
          }}
        />
      )}
      {cal && (
        <CalibrationForm
          equipmentId={id}
          onDone={() => {
            setCal(false);
            void e.reload();
          }}
        />
      )}
      <Card title="Plans">
        <table>
          <tbody>
            {d.plans.map((p) => (
              <tr key={p.id}>
                <td>{p.title}</td>
                <td>{labelOf(p.kind)}</td>
                <td>
                  {[
                    p.interval_days && `every ${p.interval_days} days`,
                    p.interval_meter && `every ${Number(p.interval_meter)} ${d.meter_unit ?? ''}`,
                  ]
                    .filter(Boolean)
                    .join(' or ')}
                </td>
                <td>
                  next{' '}
                  {p.next_due
                    ? date(p.next_due)
                    : p.next_due_meter
                      ? `at ${Number(p.next_due_meter)}`
                      : '–'}
                </td>
                <td className="muted">last {date(p.last_done)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card title="Work orders">
        <WorkOrderTable
          rows={d.work_orders.map((w) => ({
            ...w,
            equipment_code: d.code,
            equipment_name: d.name,
          }))}
        />
      </Card>
      <Card title="Calibration certificates">
        <table>
          <tbody>
            {d.calibrations.map((c) => (
              <tr key={c.id}>
                <td>{date(c.calibrated_on)}</td>
                <td>
                  <Status value={c.result} />
                </td>
                <td>{c.certificate_no ?? '–'}</td>
                <td>valid until {date(c.valid_until)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}

function PlanForm({ equipmentId, onDone }: { equipmentId: string; onDone: () => void }) {
  const [f, setF] = useState({
    title: '',
    kind: 'preventive',
    intervalDays: '',
    intervalMeter: '',
    nextDue: '',
    checklist: '',
  });
  const action = useAction();
  return (
    <Card title="New plan">
      <div className="grid">
        <Field label="Title" wide>
          <input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        </Field>
        <Field label="Kind">
          <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
            <option value="preventive">Preventive</option>
            <option value="calibration">Calibration</option>
            <option value="inspection">Inspection</option>
          </select>
        </Field>
        <Field label="Every (days)">
          <input
            value={f.intervalDays}
            onChange={(e) => setF({ ...f, intervalDays: e.target.value })}
          />
        </Field>
        <Field label="Every (meter)">
          <input
            value={f.intervalMeter}
            onChange={(e) => setF({ ...f, intervalMeter: e.target.value })}
          />
        </Field>
        <Field label="First due">
          <input
            type="date"
            value={f.nextDue}
            onChange={(e) => setF({ ...f, nextDue: e.target.value })}
          />
        </Field>
        <Field label="Checklist (one per line)" wide>
          <textarea
            rows={3}
            value={f.checklist}
            onChange={(e) => setF({ ...f, checklist: e.target.value })}
          />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.title}
          onClick={() =>
            action.run(() =>
              post('/maintenance/plans', {
                equipmentId,
                title: f.title,
                kind: f.kind,
                intervalDays: f.intervalDays ? Number(f.intervalDays) : null,
                intervalMeter: f.intervalMeter || null,
                nextDue: f.nextDue || null,
                checklist: f.checklist
                  .split('\n')
                  .map((s) => s.trim())
                  .filter(Boolean),
              }).then(onDone),
            )
          }
        >
          Save
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </Card>
  );
}

function CalibrationForm({ equipmentId, onDone }: { equipmentId: string; onDone: () => void }) {
  const [f, setF] = useState({
    calibratedOn: new Date().toISOString().slice(0, 10),
    result: 'pass',
    certificateNo: '',
    performedBy: '',
    asFound: '',
  });
  const action = useAction();
  return (
    <Card title="Calibration result">
      <div className="grid">
        <Field label="Date">
          <input
            type="date"
            value={f.calibratedOn}
            onChange={(e) => setF({ ...f, calibratedOn: e.target.value })}
          />
        </Field>
        <Field label="Result">
          <select value={f.result} onChange={(e) => setF({ ...f, result: e.target.value })}>
            <option value="pass">Pass</option>
            <option value="adjusted">Adjusted (pass after adjustment)</option>
            <option value="fail">Fail (take out of service)</option>
          </select>
        </Field>
        <Field label="Certificate no.">
          <input
            value={f.certificateNo}
            onChange={(e) => setF({ ...f, certificateNo: e.target.value })}
          />
        </Field>
        <Field label="Performed by">
          <input
            value={f.performedBy}
            onChange={(e) => setF({ ...f, performedBy: e.target.value })}
          />
        </Field>
        <Field label="As found" wide>
          <input value={f.asFound} onChange={(e) => setF({ ...f, asFound: e.target.value })} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy}
          onClick={() =>
            action.run(() =>
              post(`/maintenance/equipment/${equipmentId}/calibrations`, {
                ...f,
                certificateNo: f.certificateNo || null,
                performedBy: f.performedBy || null,
                asFound: f.asFound || null,
              }).then(onDone),
            )
          }
        >
          Save
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </Card>
  );
}

function WorkOrderTable({ rows }: { rows: WorkOrder[] | null }) {
  return (
    <table>
      <thead>
        <tr>
          <th>No.</th>
          <th>Equipment</th>
          <th>Work</th>
          <th>Priority</th>
          <th>Assigned</th>
          <th>Due</th>
          <th>Status</th>
          <th className="num">Cost</th>
        </tr>
      </thead>
      <tbody>
        {rows?.map((w) => (
          <tr key={w.id} className="click" onClick={() => go(`/work-orders/${w.id}`)}>
            <td>{w.number}</td>
            <td>{w.equipment_code}</td>
            <td>
              {w.title}
              <div className="muted">{labelOf(w.kind)}</div>
            </td>
            <td>{labelOf(w.priority)}</td>
            <td>{w.assigned_to_name ?? '–'}</td>
            <td>{date(w.due_date)}</td>
            <td>
              <Status value={w.status} />
            </td>
            <td className="num">{money(Number(w.labour_cost) + Number(w.parts_cost))}</td>
          </tr>
        ))}
        {rows?.length === 0 && (
          <tr>
            <td colSpan={8} className="muted">
              No work orders.
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

export function WorkOrderList({ canManage }: { canManage: boolean }) {
  const [open, setOpen] = useState(true);
  const wo = useApi<WorkOrder[]>(`/maintenance/work-orders${open ? '?open=true' : ''}`);
  const req = useApi<
    {
      id: string;
      number: string;
      equipment_code: string;
      description: string;
      machine_down: boolean;
      reported_by_name: string | null;
      created_at: string;
    }[]
  >(canManage ? '/maintenance/requests?status=open' : null);
  const action = useAction();
  return (
    <section>
      <div className="toolbar">
        <h2>Work orders</h2>
        <label>
          <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} /> Open
          only
        </label>
      </div>
      <ErrorText error={wo.error ?? action.error} />
      {canManage && !!req.data?.length && (
        <Card title="Fault reports to triage">
          <table>
            <tbody>
              {req.data.map((r) => (
                <tr key={r.id}>
                  <td>{r.number}</td>
                  <td>{r.equipment_code}</td>
                  <td>
                    {r.description} {r.machine_down && <Status value="down" />}
                  </td>
                  <td className="muted">
                    {r.reported_by_name}, {date(r.created_at)}
                  </td>
                  <td>
                    <button
                      disabled={action.busy}
                      onClick={() =>
                        action.run(async () =>
                          go(
                            `/work-orders/${(await post<{ id: string }>(`/maintenance/requests/${r.id}/convert`)).id}`,
                          ),
                        )
                      }
                    >
                      Open work order
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <WorkOrderTable rows={wo.data} />
    </section>
  );
}

export function WorkOrderPage({ id, canManage }: { id: string; canManage: boolean }) {
  const w = useApi<WorkOrderFull>(`/maintenance/work-orders/${id}`);
  const action = useAction();
  const [hours, setHours] = useState('');
  const [notes, setNotes] = useState('');
  if (!w.data) return <ErrorText error={w.error} />;
  const d = w.data;
  const open = ['open', 'in_progress', 'on_hold'].includes(d.status);
  const patch = (body: object) =>
    action.run(() =>
      api(`/maintenance/work-orders/${id}`, { method: 'PATCH', body: JSON.stringify(body) }).then(
        w.reload,
      ),
    );
  return (
    <section>
      <div className="toolbar">
        <h2>
          {d.number}: {d.title}
        </h2>
        <Status value={d.status} />
        <span className="grow" />
        {open && d.status === 'open' && (
          <button onClick={() => patch({ status: 'in_progress' })}>Start</button>
        )}
        {canManage && d.status === 'completed' && (
          <button
            onClick={() =>
              action.run(() => post(`/maintenance/work-orders/${id}/close`).then(w.reload))
            }
          >
            Close
          </button>
        )}
      </div>
      <p>
        <Link to={`/equipment/${d.equipment_id}`}>
          {d.equipment.code} {d.equipment.name}
        </Link>{' '}
        <Status value={d.equipment.status} />
      </p>
      <ErrorText error={action.error} />
      {d.description && <p>{d.description}</p>}
      <div className="cols">
        <Card title="Checklist">
          <ul className="plain">
            {d.checklist.map((c, i) => (
              <li key={i}>
                <label>
                  <input
                    type="checkbox"
                    disabled={!open}
                    checked={!!c.done}
                    onChange={(e) =>
                      patch({
                        checklist: d.checklist.map((x, j) =>
                          j === i ? { ...x, done: e.target.checked } : x,
                        ),
                      })
                    }
                  />{' '}
                  {c.item}
                </label>
              </li>
            ))}
            {!d.checklist.length && <li className="muted">No checklist.</li>}
          </ul>
        </Card>
        <Card title="Time and cost">
          <dl>
            <dt>Labour</dt>
            <dd>
              {Number(d.labour_hours)} h · {money(d.labour_cost)}
            </dd>
            <dt>Parts</dt>
            <dd>{money(d.parts_cost)}</dd>
            <dt>Downtime</dt>
            <dd>{Number(d.downtime_hours)} h</dd>
          </dl>
          {open && (
            <div className="buttons">
              <input
                placeholder="Hours"
                value={hours}
                onChange={(e) => setHours(e.target.value)}
                style={{ width: 80 }}
              />
              <button
                disabled={!hours}
                onClick={() =>
                  action.run(() =>
                    post(`/maintenance/work-orders/${id}/labour`, {
                      workDate: new Date().toISOString().slice(0, 10),
                      hours,
                    }).then(() => {
                      setHours('');
                      return w.reload();
                    }),
                  )
                }
              >
                Book my hours
              </button>
            </div>
          )}
        </Card>
      </div>
      {open && (
        <Card title="Complete">
          <Field label={d.kind === 'corrective' ? 'What was done to fix it' : 'Notes'} wide>
            <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <button
            className="primary"
            disabled={action.busy}
            onClick={() =>
              action.run(() =>
                post(`/maintenance/work-orders/${id}/complete`, {
                  completionNotes: notes || null,
                }).then(w.reload),
              )
            }
          >
            Complete work
          </button>
        </Card>
      )}
      {d.completion_notes && <Card title="Completion notes">{d.completion_notes}</Card>}
    </section>
  );
}

export function ReliabilityPage() {
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const r = useApi<
    {
      id: string;
      code: string;
      name: string;
      criticality: string;
      failures: number;
      downtime_hours: number;
      mtbf_hours: number | null;
      mttr_hours: number | null;
      availability_pct: number | null;
      pm_compliance_pct: number | null;
      maintenance_cost: string;
    }[]
  >(`/maintenance/reports/reliability?from=${from}&to=${to}`);
  return (
    <section>
      <div className="toolbar">
        <h2>Reliability</h2>
        <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      <ErrorText error={r.error} />
      <table>
        <thead>
          <tr>
            <th>Equipment</th>
            <th>Crit.</th>
            <th className="num">Failures</th>
            <th className="num">Downtime h</th>
            <th className="num">MTBF h</th>
            <th className="num">MTTR h</th>
            <th className="num">Availability</th>
            <th className="num">PM on time</th>
            <th className="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          {r.data?.map((e) => (
            <tr key={e.id}>
              <td>
                {e.code} {e.name}
              </td>
              <td>{e.criticality}</td>
              <td className="num">{e.failures}</td>
              <td className="num">{e.downtime_hours}</td>
              <td className="num">{e.mtbf_hours ?? '–'}</td>
              <td className="num">{e.mttr_hours ?? '–'}</td>
              <td className="num">
                {e.availability_pct === null ? '–' : `${e.availability_pct}%`}
              </td>
              <td className="num">
                {e.pm_compliance_pct === null ? '–' : `${e.pm_compliance_pct}%`}
              </td>
              <td className="num">{money(e.maintenance_cost)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
