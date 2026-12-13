import { useState } from 'react';
import { RecordTimeline } from './Timeline';
import { RecordFiles } from './Presales';
import { SalesOrderDeliveries } from './Deliveries';
import { EmailButton } from './EmailDocument';
import { api, can } from './api';
import {
  Card,
  date,
  ErrorText,
  Field,
  go,
  Link,
  money,
  num,
  openPdf,
  pct,
  post,
  Status,
  useAction,
  useApi,
} from './ui';
import { currentUserId } from './api';
import { DataTable, type Column } from './DataTable';
import { t } from './i18n';
import {
  LEGACY_PREFIX,
  legacyStatus,
  openRow,
  partyOf,
  projectOf,
  useLegacyRows,
  withLegacy,
} from './Legacy';

interface OrderRow {
  id: string;
  number: string;
  status: string;
  customer_name: string;
  project_name: string;
  quotation_number: string;
  quotation_revision: number;
  customer_po_number: string | null;
  order_date: string;
  grand_total: string;
  currency: string;
}
interface Order extends OrderRow {
  customer_id: string;
  quotation_id: string;
  opportunity_id: string | null;
  contact_name: string | null;
  option_name: string | null;
  project_reference: string | null;
  customer_po_date: string | null;
  customer_po_amount: string | null;
  po_difference_reason: string | null;
  review_checklist: { key: string; label: string; matches: boolean; note: string | null }[] | null;
  reviewed_by_name: string | null;
  reviewed_at: string | null;
  includes_installation: boolean;
  requested_delivery: string | null;
  incoterms: string | null;
  payment_terms: string | null;
  delivery_terms: string | null;
  warranty_terms: string | null;
  subtotal: string;
  discount_amount: string;
  net_total: string;
  vat_rate: string;
  vat_amount: string;
  cost_total?: string;
  margin_pct?: string;
  notes: string | null;
  acknowledged_at: string | null;
  lines: {
    id: string;
    line_no: number;
    section_title: string | null;
    model: string | null;
    description: string;
    quantity: string;
    uom: string;
    unit_price: string;
    line_total: string;
    unit_cost?: string;
    line_cost?: string;
  }[];
}

const NEXT: Record<string, { status: string; label: string }[]> = {
  confirmed: [
    { status: 'in_progress', label: 'Start work' },
    { status: 'cancelled', label: 'Cancel order' },
  ],
  in_progress: [
    { status: 'completed', label: 'Mark completed' },
    { status: 'cancelled', label: 'Cancel order' },
  ],
};

export function SalesOrderList() {
  const live = useApi<OrderRow[]>('/sales-orders');
  // Customer POs from before the ERP stand in for the sales orders of that time.
  const legacy = useLegacyRows<OrderRow>('customer_po', (d) => ({
    id: LEGACY_PREFIX + d.id,
    number: d.number,
    status: legacyStatus(d),
    customer_name: partyOf(d),
    project_name: projectOf(d),
    quotation_number: d.project_ref ?? '',
    quotation_revision: 0,
    customer_po_number: d.number,
    order_date: d.document_date ?? '',
    grand_total: d.total_amount ?? '0',
    currency: d.currency,
  }));
  const data = withLegacy(live.data, legacy);
  const error = live.error;
  const columns: Column<OrderRow>[] = [
    {
      key: 'number',
      label: t('Number'),
      value: (o) => o.number,
      render: (o) => (
        <>
          <strong>{o.number}</strong>
          <div className="muted">
            {o.quotation_number && 'from '}
            {o.quotation_number}
            {o.quotation_revision > 0 && ` Rev ${o.quotation_revision}`}
          </div>
        </>
      ),
    },
    {
      key: 'customer',
      label: t('Customer / project'),
      value: (o) => `${o.customer_name} ${o.project_name ?? ''}`,
      render: (o) => (
        <>
          {o.customer_name}
          <div className="muted">{o.project_name}</div>
        </>
      ),
    },
    {
      key: 'customer_name',
      label: t('Customer'),
      value: (o) => o.customer_name,
      facet: true,
      hidden: true,
    },
    { key: 'po', label: t('Customer PO'), value: (o) => o.customer_po_number ?? '' },
    {
      key: 'date',
      label: t('Date'),
      value: (o) => o.order_date,
      kind: 'date',
      render: (o) => date(o.order_date),
    },
    {
      key: 'status',
      label: t('Status'),
      value: (o) => o.status,
      kind: 'status',
      facet: true,
      render: (o) => <Status value={o.status} />,
    },
    { key: 'currency', label: t('Currency'), value: (o) => o.currency, facet: true, hidden: true },
    {
      key: 'total',
      label: t('Total incl. VAT'),
      value: (o) => o.grand_total,
      kind: 'money',
      total: true,
      render: (o) => money(o.grand_total, o.currency),
    },
  ];
  return (
    <>
      <DataTable
        listKey="sales-orders"
        title={t('Sales orders')}
        rows={data}
        error={error}
        columns={columns}
        rowKey={(o) => o.id}
        onOpen={(o) => openRow(o, (id) => `/sales-orders/${id}`)}
        userId={currentUserId() ?? undefined}
        presets={[
          { name: 'Open', state: { filters: { status: ['confirmed', 'in_progress'] } } },
          { name: 'Completed', state: { filters: { status: ['completed'] } } },
          { name: 'Before the ERP', state: { filters: { status: ['legacy'] } } },
        ]}
        empty={t('No sales orders yet. Convert an approved quotation to create one.')}
      />
    </>
  );
}

export function SalesOrderPage({
  id,
  canManage,
  canRequisition,
  canReserve,
  canProject,
  canInvoice,
}: {
  id: string;
  canManage: boolean;
  canRequisition: boolean;
  canReserve: boolean;
  canProject: boolean;
  canInvoice: boolean;
}) {
  const { data: o, error, setData, reload } = useApi<Order>(`/sales-orders/${id}`);
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const action = useAction();
  if (!o) return <ErrorText error={error} />;
  const patch = (body: object) =>
    action.run(async () => {
      setData(
        await api<Order>(`/sales-orders/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
      );
      setEditing(false);
    });
  const canCost = o.cost_total !== undefined;
  let section: string | null = null;
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/sales-orders">← Sales orders</Link>
      </div>
      <div className="toolbar">
        <h2>{o.number}</h2>
        <Status value={o.status} />
        <span className="grow" />
        {canManage &&
          NEXT[o.status]?.map((n) => (
            <button
              key={n.status}
              className={n.status === 'cancelled' ? '' : 'primary'}
              disabled={action.busy}
              onClick={() => {
                if (
                  n.status === 'cancelled' &&
                  !window.confirm(
                    'Cancel this order? The quotation becomes available to convert again.',
                  )
                )
                  return;
                void patch({ status: n.status });
              }}
            >
              {n.label}
            </button>
          ))}
        {canManage && !editing && o.status !== 'cancelled' && o.status !== 'completed' && (
          <button onClick={() => setEditing(true)}>Edit PO details</button>
        )}
        <button
          disabled={action.busy}
          onClick={() => action.run(() => openPdf(`/sales-orders/${id}/acknowledgement`))}
        >
          {t('Order acknowledgement')}
        </button>
        {canManage && o.status !== 'cancelled' && (
          <EmailButton
            type="sales_order"
            id={id}
            primary={!o.acknowledged_at}
            label={o.acknowledged_at ? t('Email OA again') : t('Email OA to customer')}
            onSent={() => void reload()}
          />
        )}
        {canReserve && ['confirmed', 'in_progress'].includes(o.status) && (
          <button
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const [wh] = await api<{ id: string }[]>('/warehouses');
                if (!wh) throw new Error('Set up a warehouse first');
                const r = await post<{ sku: string; short: string }[]>(
                  `/sales-orders/${id}/reserve`,
                  { warehouseId: wh.id },
                );
                const short = r.filter((x) => Number(x.short) > 0);
                setMessage(
                  !r.length
                    ? 'Nothing left to reserve.'
                    : short.length
                      ? `Reserved what is in stock. Short: ${short.map((x) => `${x.sku} ${num(x.short)}`).join(', ')}.`
                      : 'All open lines are reserved from stock.',
                );
              })
            }
          >
            Reserve stock
          </button>
        )}
        {canRequisition && ['confirmed', 'in_progress'].includes(o.status) && (
          <button
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const r = await post<{ id: string }>(`/sales-orders/${id}/requisition`, {
                  explodeBoms: true,
                });
                go(`/purchase-requisitions/${r.id}`);
              })
            }
          >
            Requisition materials
          </button>
        )}
        {can('production.orders.manage') && ['confirmed', 'in_progress'].includes(o.status) && (
          <button
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const r = await post<{ created: string[] }>(
                  `/sales-orders/${id}/plan-production`,
                  {},
                );
                if (r.created.length === 1) go(`/production-orders/${r.created[0]}`);
                else
                  setMessage(
                    r.created.length
                      ? `${r.created.length} production orders planned (Engineering › Production orders).`
                      : 'Nothing to produce: no open line is a product built in house with a released BoM.',
                  );
              })
            }
          >
            Plan production
          </button>
        )}
        {canProject && o.status !== 'cancelled' && (
          <button
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const p = await post<{ id: string }>(`/projects/from-sales-order/${id}`, {});
                go(`/projects/${p.id}`);
              })
            }
          >
            Create project
          </button>
        )}
        {canInvoice && o.status !== 'cancelled' && (
          <button
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const basis = window.confirm(
                  'Invoice what has been delivered? Choose Cancel to invoice everything ordered and not yet invoiced.',
                )
                  ? 'delivered'
                  : 'ordered';
                const inv = await post<{ id: string }>(`/finance/invoices/from-sales-order/${id}`, {
                  basis,
                });
                go(`/invoices/${inv.id}`);
              })
            }
          >
            Draft invoice
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      {message && <p className="muted">{message}</p>}
      {editing ? (
        <PoForm order={o} busy={action.busy} onSave={patch} onCancel={() => setEditing(false)} />
      ) : (
        <Card>
          <dl className="facts">
            <dt>Customer</dt>
            <dd>
              <Link to={`/customers/${o.customer_id}`}>{o.customer_name}</Link>
              {o.contact_name && ` · ${o.contact_name}`}
            </dd>
            <dt>Project</dt>
            <dd>
              {o.project_name}
              {o.project_reference && <span className="muted"> · {o.project_reference}</span>}
            </dd>
            <dt>Quotation</dt>
            <dd>
              <Link to={`/quotations/${o.quotation_id}`}>
                {o.quotation_number}
                {o.quotation_revision > 0 && ` Rev ${o.quotation_revision}`}
              </Link>
              {o.option_name && ` · ${o.option_name}`}
            </dd>
            <dt>Customer PO</dt>
            <dd>
              {o.customer_po_number ?? '–'}
              {o.customer_po_date && ` of ${date(o.customer_po_date)}`}
              {o.customer_po_amount && <small>{money(o.customer_po_amount)} before VAT</small>}
              {o.po_difference_reason && <small>Difference: {o.po_difference_reason}</small>}
            </dd>
            <dt>Scope</dt>
            <dd>{o.includes_installation ? 'Supply and install' : 'Supply only'}</dd>
            <dt>{t('Acknowledged')}</dt>
            <dd>
              {o.acknowledged_at ? (
                date(o.acknowledged_at)
              ) : (
                <span className="muted">{t('Not yet sent to the customer')}</span>
              )}
            </dd>
            <dt>Order date</dt>
            <dd>{date(o.order_date)}</dd>
            <dt>Requested delivery</dt>
            <dd>{date(o.requested_delivery)}</dd>
            <dt>Incoterms</dt>
            <dd>{o.incoterms ?? '–'}</dd>
            <dt>Payment</dt>
            <dd>{o.payment_terms ?? '–'}</dd>
            <dt>Delivery</dt>
            <dd>{o.delivery_terms ?? '–'}</dd>
            <dt>Warranty</dt>
            <dd>{o.warranty_terms ?? '–'}</dd>
          </dl>
          {o.notes && <p className="pre">{o.notes}</p>}
        </Card>
      )}
      <OrderReview order={o} />
      <Card title="Lines">
        <p className="muted small">
          All lines are copied from the quotation, including the ones not printed for the customer
          (spare parts, consumables), so that procurement and the project see the full scope.
        </p>
        <div className="scroll">
          <table className="lines">
            <thead>
              <tr>
                <th>#</th>
                <th>Model</th>
                <th>Description</th>
                <th className="num">Qty</th>
                <th className="num">Unit price</th>
                <th className="num">Total</th>
                {canCost && <th className="num">Cost</th>}
              </tr>
            </thead>
            <tbody>
              {o.lines.flatMap((l) => {
                const rows = [];
                if (l.section_title !== section) {
                  section = l.section_title;
                  rows.push(
                    <tr key={`s-${l.id}`} className="section-row">
                      <td colSpan={canCost ? 7 : 6}>{section}</td>
                    </tr>,
                  );
                }
                rows.push(
                  <tr key={l.id}>
                    <td>{l.line_no}</td>
                    <td>{l.model}</td>
                    <td className="pre">{l.description}</td>
                    <td className="num">
                      {num(l.quantity)} {l.uom}
                    </td>
                    <td className="num">{money(l.unit_price)}</td>
                    <td className="num">{money(l.line_total)}</td>
                    {canCost && <td className="num muted">{money(l.line_cost)}</td>}
                  </tr>,
                );
                return rows;
              })}
            </tbody>
          </table>
        </div>
        <div className="totals">
          <dl>
            <dt>Total</dt>
            <dd>{money(o.subtotal, o.currency)}</dd>
            {Number(o.discount_amount) > 0 && (
              <>
                <dt>Discount</dt>
                <dd>– {money(o.discount_amount)}</dd>
                <dt>After discount</dt>
                <dd>{money(o.net_total)}</dd>
              </>
            )}
            <dt>VAT {Number(o.vat_rate)}%</dt>
            <dd>{money(o.vat_amount)}</dd>
            <dt>
              <strong>Total including VAT</strong>
            </dt>
            <dd>
              <strong>{money(o.grand_total, o.currency)}</strong>
            </dd>
          </dl>
          {canCost && (
            <dl className="internal">
              <dt>Cost</dt>
              <dd>{money(o.cost_total)}</dd>
              <dt>Margin</dt>
              <dd>{pct(o.margin_pct)}</dd>
            </dl>
          )}
        </div>
      </Card>
      <SalesOrderDeliveries salesOrderId={id} />
      <RecordFiles entityType="sales_order" entityId={id} />
      <RecordTimeline entityType="sales_order" entityId={id} />
    </section>
  );
}

function PoForm({
  order,
  busy,
  onSave,
  onCancel,
}: {
  order: Order;
  busy: boolean;
  onSave: (body: object) => void;
  onCancel: () => void;
}) {
  const [f, setF] = useState({
    customerPoNumber: order.customer_po_number ?? '',
    customerPoDate: order.customer_po_date ?? '',
    requestedDelivery: order.requested_delivery ?? '',
    notes: order.notes ?? '',
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title="Purchase order details">
      <div className="grid">
        <Field label="Customer PO number">
          <input value={f.customerPoNumber} onChange={set('customerPoNumber')} />
        </Field>
        <Field label="PO date">
          <input type="date" value={f.customerPoDate} onChange={set('customerPoDate')} />
        </Field>
        <Field label="Requested delivery">
          <input type="date" value={f.requestedDelivery} onChange={set('requestedDelivery')} />
        </Field>
        <Field label="Notes" wide>
          <textarea rows={3} value={f.notes} onChange={set('notes')} />
        </Field>
      </div>
      <div className="buttons">
        <button
          className="primary"
          disabled={busy}
          onClick={() =>
            onSave({
              customerPoNumber: f.customerPoNumber || null,
              customerPoDate: f.customerPoDate || null,
              requestedDelivery: f.requestedDelivery || null,
              notes: f.notes || null,
            })
          }
        >
          Save
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </Card>
  );
}

/** The order review (G3): the customer's PO checked against the quote, point by point. */
function OrderReview({ order: o }: { order: Order }) {
  if (!o.review_checklist?.length) {
    return (
      <Card title={t('Order review')}>
        <p className="muted small">
          {t('This order was created before the order review checklist was introduced.')}
        </p>
      </Card>
    );
  }
  const differs = o.review_checklist.filter((r) => !r.matches);
  return (
    <Card title={t('Order review')}>
      <p className="muted small">
        {t("The customer's PO was checked against the quote")}
        {o.reviewed_by_name && ` ${t('by')} ${o.reviewed_by_name}`}
        {o.reviewed_at && ` ${t('on')} ${date(o.reviewed_at)}`}.{' '}
        {differs.length === 0
          ? t('Everything matched the quote.')
          : t('{n} point(s) differ from the quote.', { n: differs.length })}
      </p>
      <table className="lines">
        <thead>
          <tr>
            <th>{t('Point')}</th>
            <th>{t('Result')}</th>
            <th>{t('What differs')}</th>
          </tr>
        </thead>
        <tbody>
          {o.review_checklist.map((r) => (
            <tr key={r.key}>
              <td>{t(r.label)}</td>
              <td>
                <Status value={r.matches ? 'matches' : 'differs'} />
              </td>
              <td className="pre">{r.note ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
