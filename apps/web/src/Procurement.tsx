import { useState } from 'react';
import { RecordTimeline } from './Timeline';
import { EmailButton } from './EmailDocument';
import { api } from './api';
import {
  ApprovalCard,
  type ApprovalSummary,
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
  plain,
  post,
  type ProductOption,
  Status,
  useAction,
  useApi,
  useProducts,
  useWarehouses,
} from './ui';
import { can, currentUserId } from './api';
import { TrnValue } from './Trn';
import { DataTable, type Column } from './DataTable';
import { t } from './i18n';
import { Icon } from './icons';
import { ImportExcel, type ImportField } from './ImportExcel';
import { saveField } from './sheet';
import {
  LEGACY_PREFIX,
  legacyStatus,
  LegacyHistory,
  legacyNet,
  openRow,
  partyOf,
  useLegacyRows,
  withLegacy,
} from './Legacy';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SupplierRow {
  id: string;
  code: string;
  name: string;
  status: string;
  category: string | null;
  country: string | null;
  currency: string;
  lead_time_days: number | null;
  rating: number | null;
  payment_terms: string | null;
}
interface Supplier extends SupplierRow {
  name_ar: string | null;
  bank_verification_pending?: boolean;
  bank_changed_at?: string | null;
  bank_verified_at?: string | null;
  bank_verify_note?: string | null;
  vat_trn: string | null;
  vat_trn_as_printed?: string | null;
  vat_trn_issue?: string | null;
  trade_license_no: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  payment_terms: string | null;
  incoterms: string | null;
  notes: string | null;
  created_by: string | null;
  approved_at: string | null;
  approved_by_name: string | null;
  approval_note: string | null;
  address: Record<string, string>;
  items: {
    id: string;
    product_id: string;
    sku: string;
    product_name: string;
    uom: string;
    supplier_sku: string | null;
    unit_price: string;
    currency: string;
    min_order_qty: string;
    lead_time_days: number | null;
    is_preferred: boolean;
    valid_until: string | null;
  }[];
  performance: {
    issued_orders: number;
    spend_base: string;
    receipts: number;
    on_time_pct: string | null;
    reject_pct: string | null;
  };
}

interface ReqLine {
  id: string;
  line_no: number;
  product_id: string | null;
  sku: string | null;
  description: string;
  quantity: string;
  uom: string;
  estimated_unit_cost: string | null;
  suggested_supplier_id: string | null;
  suggested_supplier_name: string | null;
  needed_by: string | null;
  sales_order_line_id: string | null;
  bom_revision: number | null;
  ordered_qty: string;
  notes: string | null;
}
interface Requisition {
  id: string;
  number: string;
  status: string;
  title: string;
  source: string;
  needed_by: string | null;
  warehouse_id: string | null;
  warehouse_code: string | null;
  sales_order_id: string | null;
  sales_order_number: string | null;
  project_reference: string | null;
  estimated_total: string;
  requested_by_name: string;
  department_id: string | null;
  department_name: string | null;
  notes: string | null;
  created_at: string;
  lines: ReqLine[];
  orders: { id: string; number: string; status: string; supplier_name: string }[];
  rfqs: { id: string; number: string; status: string }[];
  approval: ApprovalSummary | null;
}

interface PoLine {
  id: string;
  line_no: number;
  product_id: string | null;
  sku: string | null;
  supplier_sku: string | null;
  description: string;
  quantity: string;
  uom: string;
  unit_price: string;
  line_total: string;
  received_qty: string;
  expected_delivery: string | null;
  requisition_line_id: string | null;
  sales_order_line_id: string | null;
  tracking: string | null;
  requires_inspection: boolean | null;
}
interface PurchaseOrder {
  id: string;
  number: string;
  revision: number;
  status: string;
  supplier_id: string;
  supplier_name: string;
  supplier_code: string;
  supplier_status: string;
  supplier_quality?: { quality_status: string; message: string | null } | null;
  order_date: string;
  expected_delivery: string | null;
  warehouse_id: string | null;
  warehouse_code: string | null;
  currency: string;
  fx_rate: string;
  vat_rate: string;
  incoterms: string | null;
  payment_terms: string | null;
  delivery_address: string | null;
  supplier_reference: string | null;
  requisition_id: string | null;
  requisition_number: string | null;
  rfq_id: string | null;
  rfq_number: string | null;
  sales_order_id: string | null;
  sales_order_number: string | null;
  project_reference: string | null;
  subtotal: string;
  vat_amount: string;
  total: string;
  total_base: string;
  notes: string | null;
  internal_notes: string | null;
  single_source_reason: string | null;
  buyer_name: string | null;
  issued_at: string | null;
  lines: PoLine[];
  receipts: { id: string; number: string; received_at: string; delivery_note: string | null }[];
  approval: ApprovalSummary | null;
}

interface RfqQuoteLine {
  rfq_line_id: string;
  unit_price: string;
  lead_time_days: number | null;
  notes: string | null;
}
interface RfqSupplier {
  id: string;
  supplier_id: string;
  supplier_name: string;
  supplier_code: string;
  supplier_status: string;
  status: string;
  quote_reference: string | null;
  quote_date: string | null;
  valid_until: string | null;
  currency: string | null;
  fx_rate: string | null;
  lead_time_days: number | null;
  payment_terms: string | null;
  incoterms: string | null;
  notes: string | null;
  lines: RfqQuoteLine[];
}
interface Rfq {
  id: string;
  number: string;
  status: string;
  title: string;
  requisition_id: string | null;
  requisition_number: string | null;
  response_due: string | null;
  notes: string | null;
  lines: {
    id: string;
    line_no: number;
    sku: string | null;
    description: string;
    quantity: string;
    uom: string;
  }[];
  suppliers: RfqSupplier[];
  orders: {
    id: string;
    number: string;
    status: string;
    total: string;
    currency: string;
    supplier_name: string;
  }[];
}
interface Comparison {
  lines: {
    rfq_line_id: string;
    line_no: number;
    sku: string | null;
    description: string;
    quantity: string;
    uom: string;
    best_base: string | null;
    quotes: {
      supplier_id: string;
      supplier_name: string;
      currency: string;
      unit_price: string;
      unit_price_base: string;
      line_total_base: string;
      lead_time_days: number | null;
      cheapest: boolean;
    }[];
  }[];
  suppliers: {
    supplier_id: string;
    supplier_name: string;
    supplier_status: string;
    currency: string;
    lead_time_days: number | null;
    valid_until: string | null;
    payment_terms: string | null;
    lines_quoted: number;
    complete: boolean;
    total_base: string;
    cheapest_lines: number;
  }[];
  recommended_supplier_id: string | null;
  best_per_line_total_base: string;
}

const SUPPLIER_STATUSES = ['prospective', 'approved', 'on_hold', 'blocked'];

// ---------------------------------------------------------------------------
// Shared line editor (requisitions and purchase orders)
// ---------------------------------------------------------------------------

interface EditLine {
  id?: string;
  productId: string;
  description: string;
  quantity: string;
  uom: string;
  price: string;
  neededBy: string;
}
const blankLine = (): EditLine => ({
  productId: '',
  description: '',
  quantity: '1',
  uom: 'EA',
  price: '',
  neededBy: '',
});

function LineEditor({
  lines,
  setLines,
  products,
  priceLabel,
  locked,
}: {
  lines: EditLine[];
  setLines: (l: EditLine[]) => void;
  products: ProductOption[];
  priceLabel: string;
  /** Line ids that cannot be removed (already received). */
  locked?: Set<string>;
}) {
  const set = (i: number, patch: Partial<EditLine>) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <>
      <div className="scroll">
        <table className="lines">
          <thead>
            <tr>
              <th>Product</th>
              <th>Description</th>
              <th className="num">Qty</th>
              <th>UoM</th>
              <th className="num">{priceLabel}</th>
              <th>Needed by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={l.id ?? i}>
                <td>
                  <select
                    value={l.productId}
                    onChange={(e) => {
                      const p = products.find((x) => x.id === e.target.value);
                      set(i, {
                        productId: e.target.value,
                        ...(p && { description: p.name, uom: p.uom }),
                      });
                    }}
                  >
                    <option value="">Free text</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.sku}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input
                    value={l.description}
                    onChange={(e) => set(i, { description: e.target.value })}
                  />
                </td>
                <td>
                  <input
                    className="num"
                    value={l.quantity}
                    onChange={(e) => set(i, { quantity: e.target.value })}
                  />
                </td>
                <td>
                  <input value={l.uom} onChange={(e) => set(i, { uom: e.target.value })} />
                </td>
                <td>
                  <input
                    className="num"
                    placeholder="price list"
                    value={l.price}
                    onChange={(e) => set(i, { price: e.target.value })}
                  />
                </td>
                <td>
                  <input
                    type="date"
                    value={l.neededBy}
                    onChange={(e) => set(i, { neededBy: e.target.value })}
                  />
                </td>
                <td>
                  {!(l.id && locked?.has(l.id)) && (
                    <button
                      className="link"
                      onClick={() => setLines(lines.filter((_, j) => j !== i))}
                    >
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button onClick={() => setLines([...lines, blankLine()])}>Add line</button>
    </>
  );
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------

export function SupplierList({ canEdit }: { canEdit: boolean }) {
  const [adding, setAdding] = useState(false);
  const { data, error, reload } = useApi<SupplierRow[]>('/suppliers');
  const columns: Column<SupplierRow>[] = [
    { key: 'code', label: t('Code'), value: (s) => s.code },
    {
      key: 'name',
      label: t('Name'),
      value: (s) => s.name,
      render: (s) => <strong>{s.name}</strong>,
    },
    {
      key: 'category',
      label: t('Category'),
      value: (s) => s.category ?? '',
      facet: true,
      edit: { save: (s, v) => saveField(`/suppliers/${s.id}`, 'category')(v) },
    },
    {
      key: 'country',
      label: t('Country'),
      value: (s) => s.country ?? '',
      facet: true,
      edit: { save: (s, v) => saveField(`/suppliers/${s.id}`, 'country')(v) },
    },
    { key: 'currency', label: t('Currency'), value: (s) => s.currency, facet: true },
    {
      key: 'lead',
      label: t('Lead time (days)'),
      value: (s) => s.lead_time_days,
      kind: 'number',
      hidden: true,
      edit: {
        type: 'number',
        save: (s, v) => saveField(`/suppliers/${s.id}`, 'leadTimeDays', 'int')(v),
      },
    },
    {
      key: 'terms',
      label: t('Payment terms'),
      value: (s) => s.payment_terms ?? '',
      hidden: true,
      edit: { save: (s, v) => saveField(`/suppliers/${s.id}`, 'paymentTerms')(v) },
    },
    { key: 'rating', label: t('Rating'), value: (s) => s.rating, kind: 'number', hidden: true },
    {
      key: 'status',
      label: t('Status'),
      value: (s) => s.status,
      kind: 'status',
      facet: true,
      render: (s) => <Status value={s.status} />,
    },
  ];
  return (
    <DataTable
      listKey="suppliers"
      title={t('Suppliers')}
      rows={data}
      error={error}
      columns={columns}
      rowKey={(s) => s.id}
      onOpen={(s) => go(`/suppliers/${s.id}`)}
      canEdit={canEdit}
      onEdited={reload}
      userId={currentUserId() ?? undefined}
      presets={[
        { name: 'Approved vendor list', state: { filters: { status: ['approved'] } } },
        { name: 'Prospective', state: { filters: { status: ['prospective'] } } },
        { name: 'On hold or blocked', state: { filters: { status: ['on_hold', 'blocked'] } } },
      ]}
      empty={t('No suppliers found.')}
      actions={
        canEdit && (
          <>
            <ImportExcel
              title={t('Import suppliers')}
              templateName="suppliers-template"
              fields={SUPPLIER_IMPORT}
              create={(r) =>
                post('/suppliers', {
                  name: r.name,
                  ...(r.code && { code: r.code }),
                  category: r.category ?? null,
                  country: r.country ?? null,
                  vatTrn: r.vatTrn ?? null,
                  email: r.email ?? null,
                  phone: r.phone ?? null,
                  contactName: r.contactName ?? null,
                  contactEmail: r.contactEmail ?? null,
                  ...(r.currency && { currency: r.currency.toUpperCase() }),
                  paymentTerms: r.paymentTerms ?? null,
                  ...(r.leadTimeDays && { leadTimeDays: Math.round(Number(r.leadTimeDays)) }),
                })
              }
              onDone={reload}
            />
            <button className="primary" onClick={() => setAdding(true)}>
              <Icon name="plus" size={16} /> {t('New supplier')}
            </button>
          </>
        )
      }
      intro={
        <>
          <p className="muted small">
            {t(
              'Only suppliers with status “approved” (the approved vendor list) can receive a purchase order. Imported suppliers start as prospective until approved.',
            )}
          </p>
          {adding && <SupplierForm onCancel={() => setAdding(false)} />}
        </>
      }
    />
  );
}

const SUPPLIER_IMPORT: ImportField[] = [
  {
    key: 'name',
    label: 'Name',
    required: true,
    aliases: ['Supplier', 'Supplier name'],
    example: 'Gulf Components FZE',
  },
  { key: 'code', label: 'Code', example: 'GULFCOMP' },
  { key: 'category', label: 'Category', example: 'Electronics' },
  { key: 'country', label: 'Country', example: 'United Arab Emirates' },
  { key: 'currency', label: 'Currency', example: 'AED' },
  { key: 'vatTrn', label: 'VAT TRN', aliases: ['TRN'], example: '100000000000003' },
  { key: 'email', label: 'Email', example: 'sales@example.ae' },
  { key: 'phone', label: 'Phone' },
  { key: 'contactName', label: 'Contact name' },
  { key: 'contactEmail', label: 'Contact email' },
  { key: 'paymentTerms', label: 'Payment terms', example: '30 days' },
  { key: 'leadTimeDays', label: 'Lead time (days)', kind: 'number', example: '21' },
];

function SupplierForm({ supplier, onCancel }: { supplier?: Supplier; onCancel: () => void }) {
  const s = supplier;
  const [f, setF] = useState({
    name: s?.name ?? '',
    status: s?.status ?? 'prospective',
    category: s?.category ?? '',
    country: s?.country ?? 'United Arab Emirates',
    currency: s?.currency ?? 'AED',
    vatTrn: s?.vat_trn ?? s?.vat_trn_as_printed ?? '',
    tradeLicenseNo: s?.trade_license_no ?? '',
    email: s?.email ?? '',
    phone: s?.phone ?? '',
    contactName: s?.contact_name ?? '',
    contactEmail: s?.contact_email ?? '',
    contactPhone: s?.contact_phone ?? '',
    paymentTerms: s?.payment_terms ?? '',
    incoterms: s?.incoterms ?? '',
    leadTimeDays: s?.lead_time_days?.toString() ?? '',
    rating: s?.rating?.toString() ?? '',
    line1: s?.address?.line1 ?? '',
    city: s?.address?.city ?? '',
    notes: s?.notes ?? '',
  });
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  const save = () =>
    action.run(async () => {
      const body = {
        name: f.name,
        status: f.status,
        category: f.category || null,
        country: f.country || null,
        currency: f.currency,
        vatTrn: f.vatTrn || null,
        tradeLicenseNo: f.tradeLicenseNo || null,
        email: f.email || null,
        phone: f.phone || null,
        contactName: f.contactName || null,
        contactEmail: f.contactEmail || null,
        contactPhone: f.contactPhone || null,
        paymentTerms: f.paymentTerms || null,
        incoterms: f.incoterms || null,
        leadTimeDays: f.leadTimeDays ? Number(f.leadTimeDays) : null,
        rating: f.rating ? Number(f.rating) : null,
        address: { ...(s?.address ?? {}), line1: f.line1, city: f.city, country: f.country },
        notes: f.notes || null,
      };
      const saved = await api<Supplier>(s ? `/suppliers/${s.id}` : '/suppliers', {
        method: s ? 'PATCH' : 'POST',
        body: JSON.stringify(body),
      });
      if (s) window.location.reload();
      else go(`/suppliers/${saved.id}`);
    });
  return (
    <Card title={s ? 'Edit supplier' : 'New supplier'}>
      <div className="grid">
        <Field label="Name">
          <input value={f.name} onChange={set('name')} />
        </Field>
        <Field label="Status (approved vendor list)">
          <select value={f.status} onChange={set('status')}>
            {/* Finance approves suppliers on the supplier page, not here. */}
            {SUPPLIER_STATUSES.filter((x) => x !== 'approved' || s?.status === 'approved').map(
              (x) => (
                <option key={x} value={x}>
                  {x.replace('_', ' ')}
                </option>
              ),
            )}
          </select>
        </Field>
        <Field label="Category">
          <input value={f.category} onChange={set('category')} />
        </Field>
        <Field label="Currency">
          <input value={f.currency} maxLength={3} onChange={set('currency')} />
        </Field>
        <Field label="Country">
          <input value={f.country} onChange={set('country')} />
        </Field>
        <Field label="City">
          <input value={f.city} onChange={set('city')} />
        </Field>
        <Field label="Address" wide>
          <input value={f.line1} onChange={set('line1')} />
        </Field>
        <Field label="VAT TRN">
          <input value={f.vatTrn} onChange={set('vatTrn')} />
        </Field>
        <Field label="Trade licence">
          <input value={f.tradeLicenseNo} onChange={set('tradeLicenseNo')} />
        </Field>
        <Field label="Email">
          <input value={f.email} onChange={set('email')} />
        </Field>
        <Field label="Phone">
          <input value={f.phone} onChange={set('phone')} />
        </Field>
        <Field label="Contact person">
          <input value={f.contactName} onChange={set('contactName')} />
        </Field>
        <Field label="Contact email">
          <input value={f.contactEmail} onChange={set('contactEmail')} />
        </Field>
        <Field label="Contact phone">
          <input value={f.contactPhone} onChange={set('contactPhone')} />
        </Field>
        <Field label="Payment terms">
          <input value={f.paymentTerms} onChange={set('paymentTerms')} />
        </Field>
        <Field label="Incoterms">
          <input value={f.incoterms} onChange={set('incoterms')} />
        </Field>
        <Field label="Lead time (days)">
          <input value={f.leadTimeDays} onChange={set('leadTimeDays')} />
        </Field>
        <Field label="Rating (1–5)">
          <input value={f.rating} onChange={set('rating')} />
        </Field>
        <Field label="Notes" wide>
          <textarea rows={2} value={f.notes} onChange={set('notes')} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button className="primary" disabled={action.busy || !f.name} onClick={save}>
          Save
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </Card>
  );
}

export function SupplierPage({
  id,
  canEdit,
  canVerifyBank,
  canApprove,
}: {
  id: string;
  canEdit: boolean;
  canVerifyBank: boolean;
  canApprove: boolean;
}) {
  const { data: s, error, setData } = useApi<Supplier>(`/suppliers/${id}`);
  const [editing, setEditing] = useState(false);
  const products = useProducts(canEdit);
  const [item, setItem] = useState({
    productId: '',
    unitPrice: '',
    supplierSku: '',
    leadTimeDays: '',
    validUntil: '',
    isPreferred: false,
  });
  const action = useAction();
  if (!s) return <ErrorText error={error} />;
  const saveItem = () =>
    action.run(async () => {
      setData(
        await api<Supplier>(`/suppliers/${id}/items`, {
          method: 'PUT',
          body: JSON.stringify({
            productId: item.productId,
            unitPrice: item.unitPrice,
            supplierSku: item.supplierSku || null,
            leadTimeDays: item.leadTimeDays ? Number(item.leadTimeDays) : null,
            validUntil: item.validUntil || null,
            isPreferred: item.isPreferred,
          }),
        }),
      );
      setItem({ ...item, productId: '', unitPrice: '', supplierSku: '' });
    });
  const p = s.performance;
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/suppliers">← Suppliers</Link>
      </div>
      <div className="toolbar">
        <h2>
          {s.name} <span className="muted">{s.code}</span>
        </h2>
        <Status value={s.status} />
        <span className="grow" />
        {canApprove && s.status !== 'approved' && (
          <button
            className="primary"
            disabled={action.busy || s.created_by === currentUserId()}
            title={
              s.created_by === currentUserId()
                ? t('You created this supplier, so someone else in Finance approves it')
                : t('Put it on the approved vendor list after checking its documents')
            }
            onClick={() => {
              const note = window.prompt(
                t('What did you check (trade licence, TRN, bank letter)?'),
              );
              if (note !== null)
                void action.run(async () =>
                  setData(await post<Supplier>(`/suppliers/${id}/approve`, { note: note || null })),
                );
            }}
          >
            {t('Approve supplier')}
          </button>
        )}
        {canEdit && !editing && <button onClick={() => setEditing(true)}>Edit</button>}
      </div>
      {s.status === 'prospective' && (
        <p className="warning">
          {t(
            'Not on the approved vendor list yet: purchase orders to this supplier are refused until Finance approves it.',
          )}
        </p>
      )}
      {s.bank_verification_pending && (
        <Card title="Bank details waiting for verification">
          <p>
            The bank details were changed{' '}
            {s.bank_changed_at && new Date(s.bank_changed_at).toLocaleString('en-GB')}. This
            supplier cannot be paid until someone else in finance confirms them by calling the
            supplier on a number already on file.
          </p>
          {canVerifyBank && (
            <button
              disabled={action.busy}
              onClick={() => {
                const note = window.prompt(
                  'Who did you call, on which number, and what did they confirm?',
                );
                if (note)
                  void action.run(async () =>
                    setData(await post<Supplier>(`/suppliers/${id}/verify-bank`, { note })),
                  );
              }}
            >
              Verify bank details
            </button>
          )}
          <ErrorText error={action.error} />
        </Card>
      )}
      {editing ? (
        <SupplierForm supplier={s} onCancel={() => setEditing(false)} />
      ) : (
        <Card>
          <dl className="facts">
            <dt>Category</dt>
            <dd>{s.category ?? '–'}</dd>
            <dt>Currency</dt>
            <dd>{s.currency}</dd>
            <dt>Address</dt>
            <dd>
              {[s.address?.line1, s.address?.city, s.country].filter(Boolean).join(', ') || '–'}
            </dd>
            <dt>TRN</dt>
            <dd>
              <TrnValue trn={s.vat_trn} printed={s.vat_trn_as_printed} issue={s.vat_trn_issue} />
            </dd>
            <dt>Contact</dt>
            <dd>
              {[s.contact_name, s.contact_email, s.contact_phone].filter(Boolean).join(' · ') ||
                '–'}
            </dd>
            <dt>Payment</dt>
            <dd>{s.payment_terms ?? '–'}</dd>
            <dt>Incoterms</dt>
            <dd>{s.incoterms ?? '–'}</dd>
            <dt>Lead time</dt>
            <dd>{s.lead_time_days !== null ? `${s.lead_time_days} days` : '–'}</dd>
            {s.approved_at && (
              <>
                <dt>{t('Approved by')}</dt>
                <dd>
                  {s.approved_by_name}, {date(s.approved_at)}
                  {s.approval_note && <div className="muted">{s.approval_note}</div>}
                </dd>
              </>
            )}
          </dl>
          {s.notes && <p className="pre">{s.notes}</p>}
        </Card>
      )}
      <Card title="Performance">
        <dl className="facts">
          <dt>Orders issued</dt>
          <dd>{p.issued_orders}</dd>
          <dt>Spend (AED, excl. VAT)</dt>
          <dd>{money(p.spend_base)}</dd>
          <dt>Receipts</dt>
          <dd>{p.receipts}</dd>
          <dt>On time</dt>
          <dd>{pct(p.on_time_pct)}</dd>
          <dt>Rejected at inspection</dt>
          <dd>{pct(p.reject_pct)}</dd>
        </dl>
      </Card>
      <Card title="Price list">
        <table>
          <thead>
            <tr>
              <th>Product</th>
              <th>Supplier code</th>
              <th className="num">Unit price</th>
              <th className="num">Lead time</th>
              <th>Valid until</th>
              <th>Preferred</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {s.items.map((i) => (
              <tr key={i.id}>
                <td>
                  <strong>{i.sku}</strong>
                  <div className="muted">{i.product_name}</div>
                </td>
                <td>{i.supplier_sku ?? '–'}</td>
                <td className="num">
                  {i.currency} {num(i.unit_price)} / {i.uom}
                </td>
                <td className="num">{i.lead_time_days !== null ? `${i.lead_time_days} d` : '–'}</td>
                <td>{date(i.valid_until)}</td>
                <td>{i.is_preferred ? 'Yes' : ''}</td>
                <td>
                  {canEdit && (
                    <button
                      className="link"
                      onClick={() =>
                        action.run(async () =>
                          setData(
                            await api<Supplier>(`/suppliers/${id}/items/${i.id}`, {
                              method: 'DELETE',
                            }),
                          ),
                        )
                      }
                    >
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {s.items.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  No prices yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {canEdit && (
          <div className="form inline">
            <select
              value={item.productId}
              onChange={(e) => setItem({ ...item, productId: e.target.value })}
            >
              <option value="">Product…</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.sku} · {p.name}
                </option>
              ))}
            </select>
            <input
              placeholder={`Price (${s.currency})`}
              value={item.unitPrice}
              onChange={(e) => setItem({ ...item, unitPrice: e.target.value })}
            />
            <input
              placeholder="Supplier code"
              value={item.supplierSku}
              onChange={(e) => setItem({ ...item, supplierSku: e.target.value })}
            />
            <input
              placeholder="Lead time (days)"
              value={item.leadTimeDays}
              onChange={(e) => setItem({ ...item, leadTimeDays: e.target.value })}
            />
            <input
              type="date"
              title="Valid until"
              value={item.validUntil}
              onChange={(e) => setItem({ ...item, validUntil: e.target.value })}
            />
            <label className="check">
              <input
                type="checkbox"
                checked={item.isPreferred}
                onChange={(e) => setItem({ ...item, isPreferred: e.target.checked })}
              />
              Preferred
            </label>
            <button disabled={action.busy || !item.productId || !item.unitPrice} onClick={saveItem}>
              Save price
            </button>
          </div>
        )}
        <ErrorText error={action.error} />
      </Card>
      <RecordTimeline entityType="supplier" entityId={id} />
      <LegacyHistory supplierId={id} title="History before the ERP" />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Requisitions
// ---------------------------------------------------------------------------

interface ReqRow {
  id: string;
  number: string;
  status: string;
  title: string;
  source: string;
  needed_by: string | null;
  estimated_total: string;
  requested_by_name: string;
  sales_order_number: string | null;
  created_at: string;
}
interface Suggestion {
  id: string;
  sku: string;
  name: string;
  uom: string;
  warehouse_code: string;
  min_qty: string;
  reorder_qty: string;
  available: string;
  on_order: string;
  requested: string;
  projected: string;
  suggested_qty: string;
}

export function RequisitionList({
  canCreate,
  canStock,
}: {
  canCreate: boolean;
  canStock: boolean;
}) {
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState(false);
  const { data, error } = useApi<ReqRow[]>(
    `/purchase-requisitions${status ? `?status=${status}` : ''}`,
  );
  const suggestions = useApi<Suggestion[]>(
    canStock ? '/purchase-requisitions/reorder-suggestions' : null,
  );
  const warehouses = useWarehouses();
  const action = useAction();
  return (
    <section>
      <div className="toolbar">
        <h2>Purchase requisitions</h2>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All</option>
          {[
            'draft',
            'pending_approval',
            'approved',
            'partially_ordered',
            'ordered',
            'rejected',
            'cancelled',
          ].map((s) => (
            <option key={s} value={s}>
              {s.replace('_', ' ')}
            </option>
          ))}
        </select>
        <span className="grow" />
        {canCreate && (
          <button className="primary" onClick={() => setAdding(true)}>
            New requisition
          </button>
        )}
      </div>
      {adding && <NewRequisition onCancel={() => setAdding(false)} />}
      <ErrorText error={error} />
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>Title</th>
            <th>Requested by</th>
            <th>Needed by</th>
            <th>Status</th>
            <th className="num">Estimate (AED)</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((r) => (
            <tr key={r.id} className="click" onClick={() => go(`/purchase-requisitions/${r.id}`)}>
              <td>
                <strong>{r.number}</strong>
                <div className="muted">
                  {r.source.replace('_', ' ')}
                  {r.sales_order_number && ` · ${r.sales_order_number}`}
                </div>
              </td>
              <td>{r.title}</td>
              <td>{r.requested_by_name}</td>
              <td>{date(r.needed_by)}</td>
              <td>
                <Status value={r.status} />
              </td>
              <td className="num">{money(r.estimated_total)}</td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={6} className="muted">
                No requisitions yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {canStock && suggestions.data && suggestions.data.length > 0 && (
        <Card
          title="Below reorder level"
          actions={
            canCreate &&
            warehouses.map((w) => (
              <button
                key={w.id}
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    const r = await post<{ id: string }>('/purchase-requisitions/from-reorder', {
                      warehouseId: w.id,
                    });
                    go(`/purchase-requisitions/${r.id}`);
                  })
                }
              >
                Requisition for {w.code}
              </button>
            ))
          }
        >
          <ErrorText error={action.error} />
          <table>
            <thead>
              <tr>
                <th>Product</th>
                <th>Warehouse</th>
                <th className="num">Available</th>
                <th className="num">On order</th>
                <th className="num">Requested</th>
                <th className="num">Minimum</th>
                <th className="num">Suggested</th>
              </tr>
            </thead>
            <tbody>
              {suggestions.data.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>{s.sku}</strong>
                    <div className="muted">{s.name}</div>
                  </td>
                  <td>{s.warehouse_code}</td>
                  <td className="num">{num(s.available)}</td>
                  <td className="num">{num(s.on_order)}</td>
                  <td className="num">{num(s.requested)}</td>
                  <td className="num">{num(s.min_qty)}</td>
                  <td className="num">
                    <strong>
                      {num(s.suggested_qty)} {s.uom}
                    </strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </section>
  );
}

function NewRequisition({ onCancel }: { onCancel: () => void }) {
  const products = useProducts();
  const warehouses = useWarehouses();
  const departments = useDepartments();
  const [f, setF] = useState({
    title: '',
    neededBy: '',
    warehouseId: '',
    projectReference: '',
    departmentId: '',
  });
  const [lines, setLines] = useState<EditLine[]>([blankLine()]);
  const action = useAction();
  return (
    <Card title="New requisition">
      <p className="muted small">
        {t(
          'Charge every requisition to a deal (its project code) or to a cost centre. Stock replenishment from reorder rules needs neither.',
        )}
      </p>
      <div className="grid">
        <Field label="Title" wide>
          <input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        </Field>
        <Field label="Needed by">
          <input
            type="date"
            value={f.neededBy}
            onChange={(e) => setF({ ...f, neededBy: e.target.value })}
          />
        </Field>
        <Field label="Deliver to">
          <select
            value={f.warehouseId}
            onChange={(e) => setF({ ...f, warehouseId: e.target.value })}
          >
            <option value="">–</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code} · {w.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Project code (SHA-YY-DEAL)">
          <input
            value={f.projectReference}
            onChange={(e) => setF({ ...f, projectReference: e.target.value })}
          />
        </Field>
        <Field label="Cost centre">
          <select
            value={f.departmentId}
            onChange={(e) => setF({ ...f, departmentId: e.target.value })}
          >
            <option value="">–</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.code} · {d.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <LineEditor
        lines={lines}
        setLines={setLines}
        products={products}
        priceLabel="Estimated unit cost (AED)"
      />
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.title}
          onClick={() =>
            action.run(async () => {
              const r = await post<{ id: string }>('/purchase-requisitions', {
                title: f.title,
                neededBy: f.neededBy || null,
                warehouseId: f.warehouseId || null,
                projectReference: f.projectReference || null,
                departmentId: f.departmentId || null,
                lines: reqLinesBody(lines),
              });
              go(`/purchase-requisitions/${r.id}`);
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

/** Cost centres (departments) a requisition can be charged to. */
function useDepartments() {
  return (
    useApi<{ id: string; code: string; name: string; is_active: boolean }[]>('/departments').data ??
    []
  ).filter((d) => d.is_active);
}

const reqLinesBody = (lines: EditLine[]) =>
  lines.map((l) => ({
    productId: l.productId || null,
    description: l.description || null,
    quantity: l.quantity,
    uom: l.uom || null,
    estimatedUnitCost: l.price || null,
    neededBy: l.neededBy || null,
  }));

export function RequisitionPage({
  id,
  canManage,
  canOrder,
  canRfq,
}: {
  id: string;
  canManage: boolean;
  canOrder: boolean;
  canRfq: boolean;
}) {
  const { data: r, error, setData, reload } = useApi<Requisition>(`/purchase-requisitions/${id}`);
  const [editing, setEditing] = useState<EditLine[] | null>(null);
  const [rfqSuppliers, setRfqSuppliers] = useState<string[] | null>(null);
  const [poSupplier, setPoSupplier] = useState('');
  const suppliers = useApi<SupplierRow[]>(canOrder || canRfq ? '/suppliers' : null).data ?? [];
  const products = useProducts(canManage);
  const departments = useDepartments();
  const action = useAction();
  if (!r) return <ErrorText error={error} />;
  const editable = canManage && ['draft', 'rejected'].includes(r.status);
  const charge = (body: { departmentId?: string | null; projectReference?: string | null }) =>
    action.run(async () =>
      setData(
        await api<Requisition>(`/purchase-requisitions/${id}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        }),
      ),
    );
  const orderable = ['approved', 'partially_ordered'].includes(r.status);
  const act = (path: string, body: object = {}) =>
    action.run(async () =>
      setData(await post<Requisition>(`/purchase-requisitions/${id}/${path}`, body)),
    );
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/purchase-requisitions">← Requisitions</Link>
      </div>
      <div className="toolbar">
        <h2>{r.number}</h2>
        <Status value={r.status} />
        <span className="grow" />
        {editable && !editing && (
          <>
            <button
              onClick={() =>
                setEditing(
                  r.lines.map((l) => ({
                    productId: l.product_id ?? '',
                    description: l.description,
                    quantity: plain(l.quantity),
                    uom: l.uom,
                    price: plain(l.estimated_unit_cost),
                    neededBy: l.needed_by ?? '',
                  })),
                )
              }
            >
              Edit lines
            </button>
            <button className="primary" disabled={action.busy} onClick={() => act('submit')}>
              Submit for approval
            </button>
          </>
        )}
        {canManage && r.status === 'pending_approval' && (
          <button disabled={action.busy} onClick={() => act('withdraw')}>
            Withdraw
          </button>
        )}
        {canManage && ['draft', 'rejected', 'approved', 'pending_approval'].includes(r.status) && (
          <button
            disabled={action.busy}
            onClick={() => {
              const reason = window.prompt('Reason for cancelling');
              if (reason !== null) void act('cancel', { reason: reason || null });
            }}
          >
            Cancel
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      <Card>
        <dl className="facts">
          <dt>Title</dt>
          <dd>{r.title}</dd>
          <dt>Requested by</dt>
          <dd>
            {r.requested_by_name}
            {r.department_name && ` · ${r.department_name}`}, {date(r.created_at)}
          </dd>
          <dt>Needed by</dt>
          <dd>{date(r.needed_by)}</dd>
          <dt>Deliver to</dt>
          <dd>{r.warehouse_code ?? '–'}</dd>
          {r.sales_order_id && (
            <>
              <dt>Sales order</dt>
              <dd>
                <Link to={`/sales-orders/${r.sales_order_id}`}>{r.sales_order_number}</Link>
              </dd>
            </>
          )}
          <dt>Project</dt>
          <dd>
            {editable && !r.sales_order_id ? (
              <input
                defaultValue={r.project_reference ?? ''}
                placeholder="SHA-YY-DEAL"
                onBlur={(e) => {
                  const v = e.target.value.trim() || null;
                  if (v !== r.project_reference) void charge({ projectReference: v });
                }}
              />
            ) : (
              (r.project_reference ?? '–')
            )}
          </dd>
          <dt>Cost centre</dt>
          <dd>
            {editable ? (
              <select
                value={r.department_id ?? ''}
                disabled={action.busy}
                onChange={(e) => void charge({ departmentId: e.target.value || null })}
              >
                <option value="">–</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.code} · {d.name}
                  </option>
                ))}
              </select>
            ) : (
              (r.department_name ?? '–')
            )}
          </dd>
          <dt>Estimate</dt>
          <dd>{money(r.estimated_total, 'AED')}</dd>
        </dl>
        {r.notes && <p className="pre">{r.notes}</p>}
      </Card>

      <Card title="Lines">
        {editing ? (
          <>
            <LineEditor
              lines={editing}
              setLines={setEditing}
              products={products}
              priceLabel="Estimated unit cost (AED)"
            />
            <div className="buttons">
              <button
                className="primary"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    setData(
                      await api<Requisition>(`/purchase-requisitions/${id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ lines: reqLinesBody(editing) }),
                      }),
                    );
                    setEditing(null);
                  })
                }
              >
                Save lines
              </button>
              <button onClick={() => setEditing(null)}>Cancel</button>
            </div>
          </>
        ) : (
          <table className="lines">
            <thead>
              <tr>
                <th>#</th>
                <th>Item</th>
                <th className="num">Qty</th>
                <th className="num">Ordered</th>
                <th className="num">Est. unit cost</th>
                <th>Suggested supplier</th>
                <th>Needed by</th>
              </tr>
            </thead>
            <tbody>
              {r.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.line_no}</td>
                  <td>
                    <strong>{l.sku ?? ''}</strong>
                    <div className={l.sku ? 'muted' : ''}>{l.description}</div>
                    {l.bom_revision !== null && (
                      <div className="muted small">from BoM rev {l.bom_revision}</div>
                    )}
                  </td>
                  <td className="num">
                    {num(l.quantity)} {l.uom}
                  </td>
                  <td className="num">{num(l.ordered_qty)}</td>
                  <td className="num">{money(l.estimated_unit_cost)}</td>
                  <td>{l.suggested_supplier_name ?? '–'}</td>
                  <td>{date(l.needed_by)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <ApprovalCard
        approval={r.approval}
        note={<>Approval amount: estimated total {money(r.estimated_total, 'AED')}</>}
      />

      {orderable && (canOrder || canRfq) && (
        <Card title="Buy">
          {canOrder && (
            <div className="form inline">
              <select value={poSupplier} onChange={(e) => setPoSupplier(e.target.value)}>
                <option value="">Suggested supplier of each line</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.status.replace('_', ' ')})
                  </option>
                ))}
              </select>
              <button
                className="primary"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    const po = await post<{ id: string }>(
                      `/purchase-requisitions/${id}/purchase-order`,
                      { supplierId: poSupplier || null },
                    );
                    go(`/purchase-orders/${po.id}`);
                  })
                }
              >
                Create purchase order
              </button>
            </div>
          )}
          {canRfq &&
            (rfqSuppliers ? (
              <>
                <p className="muted small">Invite suppliers to quote the open lines:</p>
                <div className="roles">
                  {suppliers
                    .filter((s) => s.status !== 'blocked')
                    .map((s) => (
                      <label key={s.id} className="check">
                        <input
                          type="checkbox"
                          checked={rfqSuppliers.includes(s.id)}
                          onChange={(e) =>
                            setRfqSuppliers(
                              e.target.checked
                                ? [...rfqSuppliers, s.id]
                                : rfqSuppliers.filter((x) => x !== s.id),
                            )
                          }
                        />
                        {s.name}
                      </label>
                    ))}
                </div>
                <div className="buttons">
                  <button
                    className="primary"
                    disabled={action.busy || !rfqSuppliers.length}
                    onClick={() =>
                      action.run(async () => {
                        const q = await post<{ id: string }>('/rfqs', {
                          requisitionId: id,
                          supplierIds: rfqSuppliers,
                        });
                        go(`/rfqs/${q.id}`);
                      })
                    }
                  >
                    Create RFQ
                  </button>
                  <button onClick={() => setRfqSuppliers(null)}>Cancel</button>
                </div>
              </>
            ) : (
              <button onClick={() => setRfqSuppliers([])}>Request quotations (RFQ)…</button>
            ))}
        </Card>
      )}

      {(r.orders.length > 0 || r.rfqs.length > 0) && (
        <Card title="Follow-up documents">
          <ul>
            {r.rfqs.map((q) => (
              <li key={q.id}>
                <Link to={`/rfqs/${q.id}`}>{q.number}</Link> <Status value={q.status} />
              </li>
            ))}
            {r.orders.map((o) => (
              <li key={o.id}>
                <Link to={`/purchase-orders/${o.id}`}>{o.number}</Link> · {o.supplier_name}{' '}
                <Status value={o.status} />
              </li>
            ))}
          </ul>
          <button className="link" onClick={() => void reload()}>
            Refresh
          </button>
        </Card>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// RFQs
// ---------------------------------------------------------------------------

export function RfqList() {
  const [status, setStatus] = useState('');
  const { data, error } = useApi<
    {
      id: string;
      number: string;
      status: string;
      title: string;
      response_due: string | null;
      requisition_number: string | null;
      invited: number | string;
      quoted: number | string;
    }[]
  >(`/rfqs${status ? `?status=${status}` : ''}`);
  return (
    <section>
      <div className="toolbar">
        <h2>Requests for quotation</h2>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All</option>
          {['draft', 'sent', 'awarded', 'cancelled'].map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </div>
      <p className="muted small">Create an RFQ from an approved requisition.</p>
      <ErrorText error={error} />
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>Title</th>
            <th>Requisition</th>
            <th>Reply by</th>
            <th>Quotes</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((q) => (
            <tr key={q.id} className="click" onClick={() => go(`/rfqs/${q.id}`)}>
              <td>
                <strong>{q.number}</strong>
              </td>
              <td>{q.title}</td>
              <td>{q.requisition_number ?? '–'}</td>
              <td>{date(q.response_due)}</td>
              <td>
                {q.quoted} of {q.invited}
              </td>
              <td>
                <Status value={q.status} />
              </td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={6} className="muted">
                No RFQs yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

export function RfqPage({ id, canManage }: { id: string; canManage: boolean }) {
  const { data: q, error, reload } = useApi<Rfq>(`/rfqs/${id}`);
  const cmp = useApi<Comparison>(`/rfqs/${id}/comparison`);
  const [quoting, setQuoting] = useState<RfqSupplier | null>(null);
  const [perLine, setPerLine] = useState<Record<string, string> | null>(null);
  const action = useAction();
  if (!q) return <ErrorText error={error} />;
  const open = ['draft', 'sent'].includes(q.status);
  const refresh = async () => {
    await reload();
    await cmp.reload();
  };
  const award = (body: object) =>
    action.run(async () => {
      const res = await post<{ purchaseOrderIds: string[] }>(`/rfqs/${id}/award`, body);
      if (res.purchaseOrderIds.length === 1) go(`/purchase-orders/${res.purchaseOrderIds[0]}`);
      else await refresh();
    });
  const c = cmp.data;
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/rfqs">← RFQs</Link>
      </div>
      <div className="toolbar">
        <h2>
          {q.number} <span className="muted">{q.title}</span>
        </h2>
        <Status value={q.status} />
        <span className="grow" />
        {canManage && q.status === 'draft' && (
          <button
            disabled={action.busy}
            onClick={() => action.run(async () => (await post(`/rfqs/${id}/sent`), refresh()))}
          >
            Mark as sent
          </button>
        )}
        {canManage && open && (
          <button
            disabled={action.busy}
            onClick={() =>
              window.confirm('Cancel this RFQ?') &&
              action.run(async () => (await post(`/rfqs/${id}/cancel`), refresh()))
            }
          >
            Cancel RFQ
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      <Card>
        <dl className="facts">
          <dt>Requisition</dt>
          <dd>
            {q.requisition_id ? (
              <Link to={`/purchase-requisitions/${q.requisition_id}`}>{q.requisition_number}</Link>
            ) : (
              '–'
            )}
          </dd>
          <dt>Reply by</dt>
          <dd>{date(q.response_due)}</dd>
        </dl>
        <p className="muted small">
          Send the RFQ to suppliers by email for now, then type their quotes in below. Prices are
          compared in AED at the exchange rate of each quote.
        </p>
      </Card>

      <Card title="Suppliers invited">
        <table>
          <thead>
            <tr>
              <th>Supplier</th>
              <th>Status</th>
              <th>Quote ref.</th>
              <th>Currency</th>
              <th>Valid until</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.suppliers.map((s) => (
              <tr key={s.id}>
                <td>
                  <Link to={`/suppliers/${s.supplier_id}`}>{s.supplier_name}</Link>{' '}
                  {s.supplier_status !== 'approved' && <Status value={s.supplier_status} />}
                </td>
                <td>
                  <Status value={s.status} />
                </td>
                <td>{s.quote_reference ?? '–'}</td>
                <td>{s.currency ?? '–'}</td>
                <td>{date(s.valid_until)}</td>
                <td className="actions">
                  {canManage && open && (
                    <>
                      <button onClick={() => setQuoting(s)}>
                        {s.status === 'quoted' ? 'Edit quote' : 'Enter quote'}
                      </button>
                      {s.status === 'invited' && (
                        <button
                          onClick={() =>
                            action.run(
                              async () => (
                                await post(`/rfqs/${id}/quotes/${s.supplier_id}/decline`),
                                refresh()
                              ),
                            )
                          }
                        >
                          Declined
                        </button>
                      )}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {quoting && (
        <QuoteForm
          rfq={q}
          s={quoting}
          onDone={async () => {
            setQuoting(null);
            await refresh();
          }}
        />
      )}

      {c && c.suppliers.length > 0 && (
        <Card title="Bid comparison (AED, excl. VAT)">
          <div className="scroll">
            <table className="lines">
              <thead>
                <tr>
                  <th>Line</th>
                  <th className="num">Qty</th>
                  {c.suppliers.map((s) => (
                    <th key={s.supplier_id} className="num">
                      {s.supplier_name}
                    </th>
                  ))}
                  {perLine && <th>Award to</th>}
                </tr>
              </thead>
              <tbody>
                {c.lines.map((l) => (
                  <tr key={l.rfq_line_id}>
                    <td>
                      <strong>{l.sku ?? ''}</strong>
                      <div className={l.sku ? 'muted' : ''}>{l.description}</div>
                    </td>
                    <td className="num">
                      {num(l.quantity)} {l.uom}
                    </td>
                    {c.suppliers.map((s) => {
                      const x = l.quotes.find((y) => y.supplier_id === s.supplier_id);
                      return (
                        <td key={s.supplier_id} className={`num${x?.cheapest ? ' cheapest' : ''}`}>
                          {x ? (
                            <>
                              {money(x.line_total_base)}
                              <div className="muted small">
                                {x.currency} {num(x.unit_price)} each
                                {x.lead_time_days !== null && ` · ${x.lead_time_days} d`}
                              </div>
                            </>
                          ) : (
                            <span className="muted">no quote</span>
                          )}
                        </td>
                      );
                    })}
                    {perLine && (
                      <td>
                        <select
                          value={perLine[l.rfq_line_id] ?? ''}
                          onChange={(e) =>
                            setPerLine({ ...perLine, [l.rfq_line_id]: e.target.value })
                          }
                        >
                          <option value="">Do not order</option>
                          {l.quotes.map((x) => (
                            <option key={x.supplier_id} value={x.supplier_id}>
                              {x.supplier_name}
                            </option>
                          ))}
                        </select>
                      </td>
                    )}
                  </tr>
                ))}
                <tr className="section-row">
                  <td colSpan={2}>Total</td>
                  {c.suppliers.map((s) => (
                    <td key={s.supplier_id} className="num">
                      <strong>{money(s.total_base)}</strong>
                      <div className="muted small">
                        {s.complete ? 'all lines' : `${s.lines_quoted} of ${c.lines.length} lines`}
                        {s.supplier_id === c.recommended_supplier_id && ' · lowest complete bid'}
                      </div>
                    </td>
                  ))}
                  {perLine && <td />}
                </tr>
              </tbody>
            </table>
          </div>
          <p className="muted small">
            Cheapest per line is highlighted. Buying each line from its cheapest supplier would
            total {money(c.best_per_line_total_base, 'AED')}.
          </p>
          {canManage && open && (
            <div className="buttons">
              {perLine ? (
                <>
                  <button
                    className="primary"
                    disabled={action.busy || !Object.values(perLine).some(Boolean)}
                    onClick={() =>
                      award({
                        lines: Object.entries(perLine)
                          .filter(([, v]) => v)
                          .map(([rfqLineId, supplierId]) => ({ rfqLineId, supplierId })),
                      })
                    }
                  >
                    Award and create POs
                  </button>
                  <button onClick={() => setPerLine(null)}>Cancel</button>
                </>
              ) : (
                <>
                  {c.suppliers
                    .filter((s) => s.complete)
                    .map((s) => (
                      <button
                        key={s.supplier_id}
                        className={s.supplier_id === c.recommended_supplier_id ? 'primary' : ''}
                        disabled={action.busy}
                        onClick={() => award({ supplierId: s.supplier_id })}
                      >
                        Award all to {s.supplier_name}
                      </button>
                    ))}
                  <button
                    onClick={() =>
                      setPerLine(
                        Object.fromEntries(
                          c.lines.map((l) => [
                            l.rfq_line_id,
                            l.quotes.find((x) => x.cheapest)?.supplier_id ?? '',
                          ]),
                        ),
                      )
                    }
                  >
                    Award line by line…
                  </button>
                </>
              )}
            </div>
          )}
        </Card>
      )}

      {q.orders.length > 0 && (
        <Card title="Purchase orders from this RFQ">
          <ul>
            {q.orders.map((o) => (
              <li key={o.id}>
                <Link to={`/purchase-orders/${o.id}`}>{o.number}</Link> · {o.supplier_name} ·{' '}
                {money(o.total, o.currency)} <Status value={o.status} />
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}

function QuoteForm({ rfq, s, onDone }: { rfq: Rfq; s: RfqSupplier; onDone: () => void }) {
  const [f, setF] = useState({
    quoteReference: s.quote_reference ?? '',
    quoteDate: s.quote_date ?? '',
    validUntil: s.valid_until ?? '',
    currency: s.currency ?? 'AED',
    fxRate: plain(s.fx_rate),
    leadTimeDays: s.lead_time_days?.toString() ?? '',
    paymentTerms: s.payment_terms ?? '',
    incoterms: s.incoterms ?? '',
  });
  const [prices, setPrices] = useState<Record<string, string>>(
    Object.fromEntries(s.lines.map((l) => [l.rfq_line_id, plain(l.unit_price)])),
  );
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title={`Quote from ${s.supplier_name}`}>
      <div className="grid">
        <Field label="Their reference">
          <input value={f.quoteReference} onChange={set('quoteReference')} />
        </Field>
        <Field label="Quote date">
          <input type="date" value={f.quoteDate} onChange={set('quoteDate')} />
        </Field>
        <Field label="Valid until">
          <input type="date" value={f.validUntil} onChange={set('validUntil')} />
        </Field>
        <Field label="Currency">
          <input value={f.currency} maxLength={3} onChange={set('currency')} />
        </Field>
        <Field label="Rate to AED (blank = company rate)">
          <input value={f.fxRate} onChange={set('fxRate')} />
        </Field>
        <Field label="Lead time (days)">
          <input value={f.leadTimeDays} onChange={set('leadTimeDays')} />
        </Field>
        <Field label="Payment terms">
          <input value={f.paymentTerms} onChange={set('paymentTerms')} />
        </Field>
        <Field label="Incoterms">
          <input value={f.incoterms} onChange={set('incoterms')} />
        </Field>
      </div>
      <table className="lines">
        <thead>
          <tr>
            <th>Line</th>
            <th className="num">Qty</th>
            <th className="num">Unit price ({f.currency})</th>
          </tr>
        </thead>
        <tbody>
          {rfq.lines.map((l) => (
            <tr key={l.id}>
              <td>
                {l.sku && <strong>{l.sku} </strong>}
                {l.description}
              </td>
              <td className="num">
                {num(l.quantity)} {l.uom}
              </td>
              <td>
                <input
                  className="num"
                  placeholder="not quoted"
                  value={prices[l.id] ?? ''}
                  onChange={(e) => setPrices({ ...prices, [l.id]: e.target.value })}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy}
          onClick={() =>
            action.run(async () => {
              await api(`/rfqs/${rfq.id}/quotes/${s.supplier_id}`, {
                method: 'PUT',
                body: JSON.stringify({
                  quoteReference: f.quoteReference || null,
                  quoteDate: f.quoteDate || null,
                  validUntil: f.validUntil || null,
                  currency: f.currency.toUpperCase(),
                  fxRate: f.fxRate || null,
                  leadTimeDays: f.leadTimeDays ? Number(f.leadTimeDays) : null,
                  paymentTerms: f.paymentTerms || null,
                  incoterms: f.incoterms || null,
                  lines: Object.entries(prices)
                    .filter(([, v]) => v !== '')
                    .map(([rfqLineId, unitPrice]) => ({ rfqLineId, unitPrice })),
                }),
              });
              onDone();
            })
          }
        >
          Save quote
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Purchase orders
// ---------------------------------------------------------------------------

interface PoRow {
  id: string;
  number: string;
  revision: number;
  status: string;
  supplier_name: string;
  order_date: string;
  expected_delivery: string | null;
  currency: string;
  total: string;
  total_base: string;
}

export function PurchaseOrderList({ canCreate }: { canCreate: boolean }) {
  const [adding, setAdding] = useState(false);
  const live = useApi<PoRow[]>('/purchase-orders');
  const legacy = useLegacyRows<PoRow>('supplier_po', (d) => ({
    id: LEGACY_PREFIX + d.id,
    number: d.number,
    revision: 0,
    status: legacyStatus(d),
    supplier_name: partyOf(d),
    order_date: d.document_date ?? '',
    expected_delivery: null,
    currency: d.currency,
    total: d.total_amount ?? '0',
    // Only AED purchases have a known AED value; others have no rate on file.
    total_base: d.currency === 'AED' ? legacyNet(d) : '',
  }));
  const data = withLegacy(live.data, legacy);
  const error = live.error;
  const today = new Date().toISOString().slice(0, 10);
  const late = (o: PoRow) =>
    !!o.expected_delivery &&
    o.expected_delivery < today &&
    ['approved', 'issued', 'partially_received'].includes(o.status);
  const columns: Column<PoRow>[] = [
    {
      key: 'number',
      label: t('Number'),
      value: (o) => o.number,
      render: (o) => (
        <strong>
          {o.number}
          {o.revision > 0 && ` Rev ${o.revision}`}
        </strong>
      ),
    },
    { key: 'supplier', label: t('Supplier'), value: (o) => o.supplier_name, facet: true },
    {
      key: 'date',
      label: t('Date'),
      value: (o) => o.order_date,
      kind: 'date',
      render: (o) => date(o.order_date),
    },
    {
      key: 'delivery',
      label: t('Delivery'),
      value: (o) => o.expected_delivery,
      kind: 'date',
      render: (o) => (
        <span className={late(o) ? 'bad-text' : ''}>
          {date(o.expected_delivery)}
          {late(o) && ` · ${t('late')}`}
        </span>
      ),
    },
    {
      key: 'late',
      label: t('Delivery status'),
      value: (o) => (late(o) ? t('Late') : t('On time')),
      facet: true,
      hidden: true,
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
      value: (o) => o.total,
      kind: 'money',
      render: (o) => money(o.total, o.currency),
    },
    {
      key: 'base',
      label: t('AED excl. VAT'),
      value: (o) => o.total_base,
      kind: 'money',
      total: true,
      render: (o) => <span className="muted">{money(o.total_base)}</span>,
    },
  ];
  return (
    <>
      <DataTable
        listKey="purchase-orders"
        title={t('Purchase orders')}
        rows={data}
        error={error}
        columns={columns}
        rowKey={(o) => o.id}
        onOpen={(o) => openRow(o, (id) => `/purchase-orders/${id}`)}
        userId={currentUserId() ?? undefined}
        presets={[
          { name: 'Awaiting approval', state: { filters: { status: ['pending_approval'] } } },
          {
            name: 'Open',
            state: { filters: { status: ['approved', 'issued', 'partially_received'] } },
          },
          { name: 'Late deliveries', state: { filters: { late: [t('Late')] } } },
          { name: 'Before the ERP', state: { filters: { status: ['legacy'] } } },
        ]}
        empty={t('No purchase orders yet.')}
        actions={
          canCreate && (
            <button className="primary" onClick={() => setAdding(true)}>
              <Icon name="plus" size={16} /> {t('New purchase order')}
            </button>
          )
        }
        intro={adding && <NewPurchaseOrder onCancel={() => setAdding(false)} />}
      />
    </>
  );
}

const poLinesBody = (lines: EditLine[]) =>
  lines.map((l) => ({
    ...(l.id && { id: l.id }),
    productId: l.productId || null,
    description: l.description || null,
    quantity: l.quantity,
    uom: l.uom || null,
    unitPrice: l.price || null,
    expectedDelivery: l.neededBy || null,
  }));

function NewPurchaseOrder({ onCancel }: { onCancel: () => void }) {
  const suppliers = useApi<SupplierRow[]>('/suppliers?status=approved').data ?? [];
  const warehouses = useWarehouses();
  const products = useProducts();
  const [f, setF] = useState({ supplierId: '', warehouseId: '', expectedDelivery: '' });
  const [lines, setLines] = useState<EditLine[]>([blankLine()]);
  const action = useAction();
  return (
    <Card title="New purchase order">
      <p className="muted small">
        Usually a PO comes from an approved requisition or an awarded RFQ. Leave a price blank to
        take it from the supplier’s price list.
      </p>
      <div className="grid">
        <Field label="Supplier (approved only)">
          <select value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value })}>
            <option value="">–</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.currency})
              </option>
            ))}
          </select>
        </Field>
        <Field label="Deliver to">
          <select
            value={f.warehouseId}
            onChange={(e) => setF({ ...f, warehouseId: e.target.value })}
          >
            <option value="">Default warehouse</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code} · {w.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Delivery date">
          <input
            type="date"
            value={f.expectedDelivery}
            onChange={(e) => setF({ ...f, expectedDelivery: e.target.value })}
          />
        </Field>
      </div>
      <LineEditor
        lines={lines}
        setLines={setLines}
        products={products}
        priceLabel="Unit price (supplier currency)"
      />
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.supplierId}
          onClick={() =>
            action.run(async () => {
              const po = await post<{ id: string }>('/purchase-orders', {
                supplierId: f.supplierId,
                warehouseId: f.warehouseId || null,
                expectedDelivery: f.expectedDelivery || null,
                lines: poLinesBody(lines),
              });
              go(`/purchase-orders/${po.id}`);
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

export function PurchaseOrderPage({
  id,
  canManage,
  canReceive,
}: {
  id: string;
  canManage: boolean;
  canReceive: boolean;
}) {
  const { data: o, error, setData, reload } = useApi<PurchaseOrder>(`/purchase-orders/${id}`);
  const [editing, setEditing] = useState<{
    header: Record<string, string>;
    lines: EditLine[];
  } | null>(null);
  const products = useProducts(canManage);
  const action = useAction();
  if (!o) return <ErrorText error={error} />;
  const ref = `${o.number}${o.revision > 0 ? ` Rev ${o.revision}` : ''}`;
  const act = (path: string, body: object = {}) =>
    action.run(async () =>
      setData(await post<PurchaseOrder>(`/purchase-orders/${id}/${path}`, body)),
    );
  const withReason = (path: string, question: string) => {
    const reason = window.prompt(question);
    if (reason !== null) void act(path, { reason: reason || null });
  };
  const editable = canManage && ['draft', 'rejected', 'approved'].includes(o.status);
  const receiving = ['issued', 'partially_received'].includes(o.status);
  const received = new Set(o.lines.filter((l) => Number(l.received_qty) > 0).map((l) => l.id));
  const startEdit = () =>
    setEditing({
      header: {
        expectedDelivery: o.expected_delivery ?? '',
        incoterms: o.incoterms ?? '',
        paymentTerms: o.payment_terms ?? '',
        deliveryAddress: o.delivery_address ?? '',
        supplierReference: o.supplier_reference ?? '',
        projectReference: o.project_reference ?? '',
        fxRate: plain(o.fx_rate),
        notes: o.notes ?? '',
        internalNotes: o.internal_notes ?? '',
        singleSourceReason: o.single_source_reason ?? '',
      },
      lines: o.lines.map((l) => ({
        id: l.id,
        productId: l.product_id ?? '',
        description: l.description,
        quantity: plain(l.quantity),
        uom: l.uom,
        price: plain(l.unit_price),
        neededBy: l.expected_delivery ?? '',
      })),
    });
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/purchase-orders">← Purchase orders</Link>
      </div>
      <div className="toolbar">
        <h2>{ref}</h2>
        <Status value={o.status} />
        <span className="grow" />
        <button
          onClick={() => action.run(() => openPdf(`/purchase-orders/${id}/pdf`))}
          disabled={action.busy}
        >
          PDF
        </button>
        {editable && !editing && <button onClick={startEdit}>Edit</button>}
        {canManage && ['draft', 'rejected'].includes(o.status) && (
          <button className="primary" disabled={action.busy} onClick={() => act('submit')}>
            Submit for approval
          </button>
        )}
        {canManage && o.status === 'pending_approval' && (
          <button disabled={action.busy} onClick={() => act('withdraw')}>
            Withdraw
          </button>
        )}
        {canManage &&
          ['approved', 'issued', 'partially_received', 'received'].includes(o.status) && (
            <EmailButton
              type="purchase_order"
              id={id}
              primary={o.status === 'approved'}
              label={o.status === 'approved' ? t('Email to supplier') : t('Email')}
              onSent={() => void reload()}
            />
          )}
        {canManage && o.status === 'approved' && (
          <button disabled={action.busy} onClick={() => act('issue')}>
            Issue to supplier
          </button>
        )}
        {canReceive && receiving && (
          <button className="primary" onClick={() => go(`/goods-receipts/new/${id}`)}>
            Receive goods
          </button>
        )}
        {canManage && receiving && (
          <>
            <button
              disabled={action.busy}
              onClick={() =>
                withReason('revise', 'What changes? The PO goes back to draft and needs approval.')
              }
            >
              Revise
            </button>
            <button
              disabled={action.busy}
              onClick={() =>
                withReason('close', 'Close the PO short (nothing more will be received). Reason:')
              }
            >
              Close
            </button>
          </>
        )}
        {canManage &&
          !['received', 'closed', 'cancelled', 'partially_received'].includes(o.status) && (
            <button
              disabled={action.busy}
              onClick={() => withReason('cancel', 'Reason for cancelling')}
            >
              Cancel
            </button>
          )}
      </div>
      <ErrorText error={action.error} />
      {o.supplier_quality?.message && !['received', 'closed', 'cancelled'].includes(o.status) && (
        <p className={o.supplier_quality.quality_status === 'disapproved' ? 'error' : 'warning'}>
          <Status value={o.supplier_quality.quality_status} /> {t(o.supplier_quality.message)}
          {can('quality.read') && (
            <>
              {' '}
              <Link to="/supplier-ratings">{t('Supplier evaluation')}</Link>
            </>
          )}
        </p>
      )}
      {o.supplier_status !== 'approved' && ['draft', 'rejected'].includes(o.status) && (
        <p className="warning">
          {o.supplier_name} is not on the approved vendor list (status{' '}
          {o.supplier_status.replace('_', ' ')}). Approve the supplier or change it before
          submitting.
        </p>
      )}
      {editing ? (
        <Card title="Edit purchase order">
          <div className="grid">
            {(
              [
                ['expectedDelivery', 'Delivery date', 'date'],
                ['incoterms', 'Incoterms'],
                ['paymentTerms', 'Payment terms'],
                ['deliveryAddress', 'Deliver to'],
                ['supplierReference', 'Supplier reference'],
                ['projectReference', 'Project reference'],
                ['fxRate', `Rate ${o.currency} → AED`],
              ] as const
            ).map(([k, label, type]) => (
              <Field key={k} label={label}>
                <input
                  type={type ?? 'text'}
                  value={editing.header[k]}
                  onChange={(e) =>
                    setEditing({ ...editing, header: { ...editing.header, [k]: e.target.value } })
                  }
                />
              </Field>
            ))}
            <Field label="Notes (printed)" wide>
              <textarea
                rows={2}
                value={editing.header.notes}
                onChange={(e) =>
                  setEditing({ ...editing, header: { ...editing.header, notes: e.target.value } })
                }
              />
            </Field>
            <Field label="Internal notes" wide>
              <textarea
                rows={2}
                value={editing.header.internalNotes}
                onChange={(e) =>
                  setEditing({
                    ...editing,
                    header: { ...editing.header, internalNotes: e.target.value },
                  })
                }
              />
            </Field>
            <Field
              label="Single-source reason (fewer quotes than the purchasing rule asks for)"
              wide
            >
              <textarea
                rows={2}
                value={editing.header.singleSourceReason}
                placeholder={t(
                  'For example: sole UAE distributor of the brand the customer specified',
                )}
                onChange={(e) =>
                  setEditing({
                    ...editing,
                    header: { ...editing.header, singleSourceReason: e.target.value },
                  })
                }
              />
            </Field>
          </div>
          <LineEditor
            lines={editing.lines}
            setLines={(lines) => setEditing({ ...editing, lines })}
            products={products}
            priceLabel={`Unit price (${o.currency})`}
            locked={received}
          />
          {o.status === 'approved' && (
            <p className="muted small">
              Changing prices, quantities, supplier or currency sends the PO back for approval.
            </p>
          )}
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  const h = editing.header;
                  setData(
                    await api<PurchaseOrder>(`/purchase-orders/${id}`, {
                      method: 'PATCH',
                      body: JSON.stringify({
                        expectedDelivery: h.expectedDelivery || null,
                        incoterms: h.incoterms || null,
                        paymentTerms: h.paymentTerms || null,
                        deliveryAddress: h.deliveryAddress || null,
                        supplierReference: h.supplierReference || null,
                        projectReference: h.projectReference || null,
                        ...(h.fxRate && { fxRate: h.fxRate }),
                        notes: h.notes || null,
                        internalNotes: h.internalNotes || null,
                        singleSourceReason: h.singleSourceReason.trim() || null,
                        lines: poLinesBody(editing.lines),
                      }),
                    }),
                  );
                  setEditing(null);
                })
              }
            >
              Save
            </button>
            <button onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </Card>
      ) : (
        <Card>
          <dl className="facts">
            <dt>Supplier</dt>
            <dd>
              <Link to={`/suppliers/${o.supplier_id}`}>{o.supplier_name}</Link>{' '}
              <span className="muted">{o.supplier_code}</span>
            </dd>
            <dt>Order date</dt>
            <dd>{date(o.order_date)}</dd>
            <dt>Delivery date</dt>
            <dd>{date(o.expected_delivery)}</dd>
            <dt>Deliver to</dt>
            <dd>{o.delivery_address ?? o.warehouse_code ?? '–'}</dd>
            <dt>Incoterms</dt>
            <dd>{o.incoterms ?? '–'}</dd>
            <dt>Payment</dt>
            <dd>{o.payment_terms ?? '–'}</dd>
            <dt>Supplier reference</dt>
            <dd>{o.supplier_reference ?? '–'}</dd>
            <dt>From</dt>
            <dd>
              {o.requisition_id && (
                <Link to={`/purchase-requisitions/${o.requisition_id}`}>
                  {o.requisition_number}
                </Link>
              )}{' '}
              {o.rfq_id && <Link to={`/rfqs/${o.rfq_id}`}>{o.rfq_number}</Link>}{' '}
              {o.sales_order_id && (
                <Link to={`/sales-orders/${o.sales_order_id}`}>{o.sales_order_number}</Link>
              )}
              {!o.requisition_id && !o.rfq_id && !o.sales_order_id && '–'}
            </dd>
            <dt>Project</dt>
            <dd>{o.project_reference ?? '–'}</dd>
            <dt>Buyer</dt>
            <dd>{o.buyer_name ?? '–'}</dd>
            {o.currency !== 'AED' && (
              <>
                <dt>Exchange rate</dt>
                <dd>
                  1 {o.currency} = {num(o.fx_rate)} AED
                </dd>
              </>
            )}
          </dl>
          {o.notes && <p className="pre">{o.notes}</p>}
          {o.internal_notes && <p className="pre muted">Internal: {o.internal_notes}</p>}
          {o.single_source_reason && (
            <p className="pre">
              <strong>{t('Single-source reason')}:</strong> {o.single_source_reason}
            </p>
          )}
        </Card>
      )}

      {!editing && (
        <Card title="Lines">
          <div className="scroll">
            <table className="lines">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Item</th>
                  <th className="num">Qty</th>
                  <th className="num">Received</th>
                  <th className="num">Unit price</th>
                  <th className="num">Total</th>
                  <th>Delivery</th>
                </tr>
              </thead>
              <tbody>
                {o.lines.map((l) => (
                  <tr key={l.id}>
                    <td>{l.line_no}</td>
                    <td>
                      <strong>{l.sku ?? ''}</strong>
                      <div className={l.sku ? 'muted' : ''}>{l.description}</div>
                      {(l.tracking === 'lot' ||
                        l.tracking === 'serial' ||
                        l.requires_inspection) && (
                        <div className="muted small">
                          {l.tracking !== 'none' && `${l.tracking} tracked`}
                          {l.requires_inspection && ' · inspection on receipt'}
                        </div>
                      )}
                    </td>
                    <td className="num">
                      {num(l.quantity)} {l.uom}
                    </td>
                    <td className="num">{num(l.received_qty)}</td>
                    <td className="num">{num(l.unit_price)}</td>
                    <td className="num">{money(l.line_total)}</td>
                    <td>{date(l.expected_delivery)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="totals">
            <dl>
              <dt>Subtotal</dt>
              <dd>{money(o.subtotal, o.currency)}</dd>
              <dt>VAT {Number(o.vat_rate)}%</dt>
              <dd>{money(o.vat_amount)}</dd>
              <dt>
                <strong>Total</strong>
              </dt>
              <dd>
                <strong>{money(o.total, o.currency)}</strong>
              </dd>
            </dl>
            <dl className="internal">
              <dt>AED excl. VAT</dt>
              <dd>{money(o.total_base)}</dd>
            </dl>
          </div>
        </Card>
      )}

      <ApprovalCard
        approval={o.approval}
        note={<>Approval amount: subtotal in AED before VAT, {money(o.total_base, 'AED')}</>}
      />

      {o.receipts.length > 0 && (
        <Card title="Receipts">
          <ul>
            {o.receipts.map((g) => (
              <li key={g.id}>
                <Link to={`/goods-receipts/${g.id}`}>{g.number}</Link> · {date(g.received_at)}
                {g.delivery_note && ` · DN ${g.delivery_note}`}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <RecordTimeline entityType="purchase_order" entityId={id} />
    </section>
  );
}

/** The purchasing rules (PUR-2): quotes a purchase order needs from an amount. */
export function PurchasingRules({ canManage }: { canManage: boolean }) {
  const { data, error, setData } = useApi<{ min_quotes: number; quotes_required_from: string }>(
    '/procurement/settings',
  );
  const [f, setF] = useState<{ minQuotes: string; from: string } | null>(null);
  const action = useAction();
  if (!data) return <ErrorText error={error} />;
  const form = f ?? { minQuotes: String(data.min_quotes), from: plain(data.quotes_required_from) };
  return (
    <section className="page">
      <div className="toolbar">
        <h2>{t('Purchasing rules')}</h2>
      </div>
      <Card title={t('Supplier quotes')}>
        <p className="muted">
          {t(
            'From this amount (AED, before VAT) a purchase order needs quotes from this many suppliers, recorded on its RFQ, or a written single-source reason that the approvers see.',
          )}
        </p>
        <div className="grid">
          <Field label={t('Quotes needed')}>
            <input
              type="number"
              min={1}
              max={10}
              disabled={!canManage}
              value={form.minQuotes}
              onChange={(e) => setF({ ...form, minQuotes: e.target.value })}
            />
          </Field>
          <Field label={t('From amount (AED, before VAT)')}>
            <input
              disabled={!canManage}
              value={form.from}
              onChange={(e) => setF({ ...form, from: e.target.value })}
            />
          </Field>
        </div>
        <ErrorText error={action.error} />
        {canManage && (
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy || !f}
              onClick={() =>
                action.run(async () => {
                  setData(
                    await api<{ min_quotes: number; quotes_required_from: string }>(
                      '/procurement/settings',
                      {
                        method: 'PUT',
                        body: JSON.stringify({
                          minQuotes: Number(form.minQuotes),
                          quotesRequiredFrom: form.from.trim(),
                        }),
                      },
                    ),
                  );
                  setF(null);
                })
              }
            >
              {t('Save')}
            </button>
          </div>
        )}
      </Card>
    </section>
  );
}
