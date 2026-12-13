import { useState } from 'react';
import { RecordFiles } from './Presales';
import {
  Card,
  date,
  ErrorText,
  Field,
  go,
  Link,
  money,
  num,
  post,
  Status,
  useAction,
  useApi,
  useProducts,
  useWarehouses,
} from './ui';

interface ProductionRow {
  id: string;
  number: string;
  status: string;
  sku: string;
  product_name: string;
  uom: string;
  quantity: string;
  due_date: string | null;
  sales_order_id: string | null;
  sales_order_number: string | null;
  fat_result: 'passed' | 'failed' | null;
  created_at: string;
}
interface Component {
  id: string;
  sku: string;
  name: string;
  uom: string;
  tracking: string;
  quantity_required: string;
  quantity_issued: string;
  available: string | null;
}
interface ProductionOrder extends ProductionRow {
  tracking: string;
  warehouse_code: string | null;
  bom_revision: number | null;
  project_reference: string | null;
  notes: string | null;
  released_at: string | null;
  released_by_name: string | null;
  material_cost: string;
  unit_cost: string | null;
  fat_at: string | null;
  fat_by_name: string | null;
  fat_notes: string | null;
  fat_document_name: string | null;
  completed_at: string | null;
  components: Component[];
  serials: { id: string; serial_no: string }[];
  /** MFG-4: the project's shop drawings for this product. */
  drawings: {
    project_id: string;
    project_code: string;
    ok: boolean;
    waived: boolean;
    note: string | null;
    reason: string | null;
  } | null;
}
interface Doc {
  id: string;
  file_name: string;
  category: string | null;
}

const STEPS = ['planned', 'released', 'in_progress', 'completed'];

/** Production orders (G7): what the factory builds, from released BoMs. */
export function ProductionList({ canManage }: { canManage: boolean }) {
  const [status, setStatus] = useState('open');
  const [adding, setAdding] = useState(false);
  const { data, error } = useApi<ProductionRow[]>(
    `/production-orders${status ? `?status=${status}` : ''}`,
  );
  return (
    <section>
      <div className="toolbar">
        <h2>Production orders</h2>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">Open</option>
          <option value="">All</option>
          {['planned', 'released', 'in_progress', 'completed', 'cancelled'].map((s) => (
            <option key={s} value={s}>
              {s.replace('_', ' ')}
            </option>
          ))}
        </select>
        <span className="grow" />
        {canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            New production order
          </button>
        )}
      </div>
      <p className="muted small">
        Planned from a sales order (Plan production) or by hand. Materials are issued into work in
        progress; finished units enter stock after a passed factory acceptance test (FAT).
      </p>
      {adding && <NewProduction onCancel={() => setAdding(false)} />}
      <ErrorText error={error} />
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>Product</th>
            <th className="num">Quantity</th>
            <th>Sales order</th>
            <th>Due</th>
            <th>FAT</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((o) => (
            <tr key={o.id} className="click" onClick={() => go(`/production-orders/${o.id}`)}>
              <td>
                <strong>{o.number}</strong>
              </td>
              <td>
                {o.sku} <span className="muted">{o.product_name}</span>
              </td>
              <td className="num">
                {num(o.quantity)} {o.uom}
              </td>
              <td>{o.sales_order_number ?? '–'}</td>
              <td>{date(o.due_date)}</td>
              <td>{o.fat_result ? <Status value={o.fat_result} /> : '–'}</td>
              <td>
                <Status value={o.status} />
              </td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={7} className="muted">
                No production orders.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

function NewProduction({ onCancel }: { onCancel: () => void }) {
  const products = useProducts().filter((p) =>
    ['finished_good', 'assembly'].includes((p as { kind?: string }).kind ?? ''),
  );
  const warehouses = useWarehouses();
  const [f, setF] = useState({ productId: '', quantity: '1', dueDate: '', warehouseId: '' });
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title="New production order">
      <div className="grid">
        <Field label="Product (needs a released BoM)">
          <select value={f.productId} onChange={set('productId')}>
            <option value="">Choose…</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.sku} · {p.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Quantity">
          <input inputMode="decimal" value={f.quantity} onChange={set('quantity')} />
        </Field>
        <Field label="Due">
          <input type="date" value={f.dueDate} onChange={set('dueDate')} />
        </Field>
        <Field label="Warehouse">
          <select value={f.warehouseId} onChange={set('warehouseId')}>
            <option value="">Main</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code} · {w.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.productId}
          onClick={() =>
            action.run(async () => {
              const o = await post<{ id: string }>('/production-orders', {
                productId: f.productId,
                quantity: f.quantity,
                dueDate: f.dueDate || null,
                warehouseId: f.warehouseId || null,
              });
              go(`/production-orders/${o.id}`);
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

export function ProductionPage({
  id,
  canManage,
  canFat,
}: {
  id: string;
  canManage: boolean;
  canFat: boolean;
}) {
  const { data: o, error, setData } = useApi<ProductionOrder>(`/production-orders/${id}`);
  const [fat, setFat] = useState(false);
  const [serials, setSerials] = useState('');
  const action = useAction();
  if (!o) return <ErrorText error={error} />;
  const act = (path: string, body: object = {}) =>
    action.run(async () =>
      setData(await post<ProductionOrder>(`/production-orders/${id}/${path}`, body)),
    );
  const step = STEPS.indexOf(o.status);
  const allIssued = o.components.every(
    (c) => Number(c.quantity_issued) >= Number(c.quantity_required),
  );
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/production-orders">← Production orders</Link>
      </div>
      <div className="toolbar">
        <h2>
          {o.number} · {o.sku}
        </h2>
        <Status value={o.status} />
        <span className="grow" />
        {canManage && o.status === 'planned' && (
          <button
            className="primary"
            disabled={action.busy || (!!o.drawings && !o.drawings.ok)}
            title={o.drawings && !o.drawings.ok ? (o.drawings.reason ?? undefined) : undefined}
            onClick={() => act('release')}
          >
            Release to the floor
          </button>
        )}
        {canManage && ['released', 'in_progress'].includes(o.status) && !allIssued && (
          <button className="primary" disabled={action.busy} onClick={() => act('issue')}>
            Issue materials
          </button>
        )}
        {canFat && o.status === 'in_progress' && allIssued && (
          <button disabled={action.busy} onClick={() => setFat(true)}>
            Record FAT
          </button>
        )}
        {canManage && ['planned', 'released'].includes(o.status) && (
          <button
            disabled={action.busy}
            onClick={() => {
              const reason = window.prompt('Why is this order cancelled?');
              if (reason) void act('cancel', { reason });
            }}
          >
            Cancel order
          </button>
        )}
      </div>
      <ol className="steps">
        {['Planned', 'Released', 'Materials issued', 'Built and in stock'].map((s, i) => (
          <li
            key={s}
            className={i < step || o.status === 'completed' ? 'done' : i === step ? 'current' : ''}
          >
            {s}
          </li>
        ))}
      </ol>
      <ErrorText error={action.error} />
      {o.status === 'planned' && o.drawings && !o.drawings.ok && (
        <p className="warning">
          {o.drawings.reason}. The order is released once the customer approves the shop drawings on
          the{' '}
          <Link to={`/projects/${o.drawings.project_id}`}>project&apos;s submittal register</Link>.
        </p>
      )}
      <Card>
        <dl className="facts">
          <dt>Product</dt>
          <dd>
            {o.sku} · {o.product_name} {o.bom_revision && <small>BoM rev {o.bom_revision}</small>}
          </dd>
          <dt>Quantity</dt>
          <dd>
            {num(o.quantity)} {o.uom}
          </dd>
          <dt>For</dt>
          <dd>
            {o.sales_order_id ? (
              <Link to={`/sales-orders/${o.sales_order_id}`}>{o.sales_order_number}</Link>
            ) : (
              'Stock'
            )}
            {o.project_reference && <small>Project {o.project_reference}</small>}
          </dd>
          {o.drawings && (
            <>
              <dt>Customer drawings</dt>
              <dd>
                {o.drawings.waived
                  ? `Not needed: ${o.drawings.note ?? ''}`
                  : o.drawings.ok
                    ? 'Approved'
                    : 'Waiting for approval'}{' '}
                <small>
                  <Link to={`/projects/${o.drawings.project_id}`}>{o.drawings.project_code}</Link>
                </small>
              </dd>
            </>
          )}
          <dt>Due</dt>
          <dd>{date(o.due_date)}</dd>
          <dt>Warehouse</dt>
          <dd>{o.warehouse_code ?? '–'}</dd>
          <dt>Released</dt>
          <dd>{o.released_at ? `${date(o.released_at)} by ${o.released_by_name ?? '–'}` : '–'}</dd>
          <dt>Materials issued</dt>
          <dd>{money(o.material_cost, 'AED')}</dd>
          {o.unit_cost && (
            <>
              <dt>Unit cost</dt>
              <dd>{money(o.unit_cost, 'AED')}</dd>
            </>
          )}
          <dt>FAT</dt>
          <dd>
            {o.fat_result ? (
              <>
                <Status value={o.fat_result} /> {date(o.fat_at)} by {o.fat_by_name ?? '–'}
                {o.fat_document_name && <small>{o.fat_document_name}</small>}
                {o.fat_notes && <small>{o.fat_notes}</small>}
              </>
            ) : (
              'Not tested yet'
            )}
          </dd>
        </dl>
        {o.notes && <p className="pre">{o.notes}</p>}
      </Card>
      {fat && (
        <FatForm
          order={o}
          onDone={(n) => {
            setData(n);
            setFat(false);
          }}
          onCancel={() => setFat(false)}
        />
      )}
      {canManage && o.status === 'in_progress' && o.fat_result === 'passed' && (
        <Card title="Finish the order">
          {o.tracking === 'serial' && (
            <Field label={`Serial numbers, one per unit (${num(o.quantity)})`} wide>
              <textarea rows={3} value={serials} onChange={(e) => setSerials(e.target.value)} />
            </Field>
          )}
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                act('complete', {
                  serialNos: serials
                    .split(/[\s,;]+/)
                    .map((x) => x.trim())
                    .filter(Boolean),
                })
              }
            >
              Put finished units into stock
            </button>
          </div>
        </Card>
      )}
      <Card title="Materials (from the released BoM)">
        <table className="lines">
          <thead>
            <tr>
              <th>Item</th>
              <th className="num">Needed</th>
              <th className="num">Issued</th>
              <th className="num">Free in stock</th>
            </tr>
          </thead>
          <tbody>
            {o.components.map((c) => (
              <tr key={c.id}>
                <td>
                  {c.sku} <span className="muted">{c.name}</span>
                </td>
                <td className="num">
                  {num(c.quantity_required)} {c.uom}
                </td>
                <td className="num">{num(c.quantity_issued)}</td>
                <td className="num">{c.available === null ? '–' : num(c.available)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {o.serials.length > 0 && (
        <Card title="Serial numbers built">
          <p>{o.serials.map((s) => s.serial_no).join(', ')}</p>
        </Card>
      )}
      <RecordFiles entityType="production_order" entityId={o.id} />
    </section>
  );
}

function FatForm({
  order,
  onDone,
  onCancel,
}: {
  order: ProductionOrder;
  onDone: (o: ProductionOrder) => void;
  onCancel: () => void;
}) {
  const docs = useApi<Doc[]>(`/documents?entityType=production_order&entityId=${order.id}`);
  const reports = (docs.data ?? []).filter((d) => d.category === 'fat_report');
  const [f, setF] = useState({ result: 'passed', documentId: '', notes: '' });
  const action = useAction();
  return (
    <Card title="Factory acceptance test">
      <p className="muted small">
        File the signed FAT report under this order (category "FAT report") first. The person who
        released the order cannot sign its test.
      </p>
      <div className="grid">
        <Field label="Result">
          <select value={f.result} onChange={(e) => setF({ ...f, result: e.target.value })}>
            <option value="passed">Passed</option>
            <option value="failed">Failed</option>
          </select>
        </Field>
        <Field label="FAT report">
          <select value={f.documentId} onChange={(e) => setF({ ...f, documentId: e.target.value })}>
            <option value="">{reports.length ? 'Choose…' : 'No FAT report filed yet'}</option>
            {reports.map((d) => (
              <option key={d.id} value={d.id}>
                {d.file_name}
              </option>
            ))}
          </select>
        </Field>
        <Field label={f.result === 'failed' ? 'What failed' : 'Notes'} wide>
          <input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
        </Field>
      </div>
      <ErrorText error={action.error ?? docs.error} />
      <div className="buttons">
        <button onClick={() => void docs.reload()}>Refresh files</button>
        <button
          className="primary"
          disabled={action.busy || !f.documentId}
          onClick={() =>
            action.run(async () =>
              onDone(
                await post<ProductionOrder>(`/production-orders/${order.id}/fat`, {
                  result: f.result,
                  documentId: f.documentId,
                  notes: f.notes || null,
                }),
              ),
            )
          }
        >
          Record
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </Card>
  );
}
