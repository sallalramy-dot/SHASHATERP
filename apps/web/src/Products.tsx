import { useState } from 'react';
import { RecordTimeline } from './Timeline';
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
  num,
  plain,
  Status,
  useAction,
  post,
  useApi,
} from './ui';
import { currentUserId } from './api';
import { DataTable, type Column } from './DataTable';
import { t } from './i18n';
import { Icon } from './icons';
import { ImportExcel, type ImportField } from './ImportExcel';
import { saveField } from './sheet';

export interface Product {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  kind: string;
  category: string | null;
  uom: string;
  is_purchased: boolean;
  is_manufactured: boolean;
  standard_cost: string | null;
  cost_currency: string;
  supplier_discount_pct: string;
  lead_time_days: number | null;
  status: string;
  tracking: string;
  requires_inspection: boolean;
  barcode: string | null;
  released_revision?: number | null;
}
interface RolledCost {
  unitCost: string | null;
  source: string;
  missing: string[];
}
interface BomSummary {
  id: string;
  revision: number;
  status: string;
  line_count: string;
  released_at: string | null;
  released_by_name: string | null;
  change_summary: string | null;
  created_at: string;
}
interface ProductDetail extends Product {
  boms: BomSummary[];
  used_in: {
    id: string;
    sku: string;
    name: string;
    revision: number;
    status: string;
    quantity: string;
  }[];
  rolled_cost: RolledCost;
}
interface BomLine {
  component_product_id: string;
  sku: string;
  name: string;
  uom: string;
  quantity: string;
  scrap_pct: string;
  reference: string | null;
  notes: string | null;
  standard_cost: string | null;
  cost_currency: string;
}
interface Bom {
  id: string;
  product_id: string;
  product_sku: string;
  product_name: string;
  product_uom: string;
  revision: number;
  status: string;
  base_quantity: string;
  notes: string | null;
  change_summary: string | null;
  released_at: string | null;
  released_by_name: string | null;
  created_by_name: string | null;
  lines: BomLine[];
  tree: {
    level: number;
    sku: string;
    name: string;
    uom: string;
    extended_quantity: string;
    released_revision: number | null;
  }[];
  rolled_cost: RolledCost;
  approval: { approved: boolean; reason: string } | null;
  approval_request: { id: string; status: string; submitted_at: string } | null;
}

const KINDS = ['finished_good', 'assembly', 'component', 'raw_material', 'service'];

export function ProductList({ canEdit }: { canEdit: boolean }) {
  const { data, error, reload } = useApi<Product[]>('/products');
  const [creating, setCreating] = useState(false);
  const columns: Column<Product>[] = [
    { key: 'sku', label: t('SKU'), value: (p) => p.sku, render: (p) => <strong>{p.sku}</strong> },
    {
      key: 'name',
      label: t('Name'),
      value: (p) => p.name,
      edit: { save: (p, v) => saveField(`/products/${p.id}`, 'name')(v) },
    },
    { key: 'kind', label: t('Kind'), value: (p) => labelOf(p.kind), facet: true },
    {
      key: 'category',
      label: t('Category'),
      value: (p) => p.category ?? '',
      facet: true,
      hidden: true,
      edit: { save: (p, v) => saveField(`/products/${p.id}`, 'category')(v) },
    },
    { key: 'uom', label: t('UoM'), value: (p) => p.uom },
    {
      key: 'cost',
      label: t('Purchase cost'),
      value: (p) => p.standard_cost,
      kind: 'number',
      render: (p) => (p.standard_cost ? `${p.cost_currency} ${num(p.standard_cost)}` : '–'),
      edit: {
        type: 'number',
        raw: (p) => p.standard_cost ?? '',
        save: (p, v) => saveField(`/products/${p.id}`, 'standardCost', 'decimal')(v),
      },
    },
    {
      key: 'lead',
      label: t('Lead time (days)'),
      value: (p) => p.lead_time_days,
      kind: 'number',
      hidden: true,
      edit: {
        type: 'number',
        save: (p, v) => saveField(`/products/${p.id}`, 'leadTimeDays', 'int')(v),
      },
    },
    { key: 'tracking', label: t('Tracking'), value: (p) => p.tracking, facet: true, hidden: true },
    {
      key: 'bom',
      label: t('BoM'),
      value: (p) => (p.released_revision ? `Rev ${p.released_revision}` : ''),
    },
    {
      key: 'status',
      label: t('Status'),
      value: (p) => p.status,
      kind: 'status',
      facet: true,
      render: (p) => <Status value={p.status} />,
    },
  ];
  return (
    <DataTable
      listKey="products"
      title={t('Products')}
      rows={data}
      error={error}
      columns={columns}
      rowKey={(p) => p.id}
      onOpen={(p) => go(`/products/${p.id}`)}
      canEdit={canEdit}
      onEdited={reload}
      userId={currentUserId() ?? undefined}
      presets={[
        { name: 'Finished goods', state: { filters: { kind: ['Finished good'] } } },
        { name: 'Components', state: { filters: { kind: ['Component', 'Raw material'] } } },
        { name: 'Active', state: { filters: { status: ['active'] } } },
      ]}
      empty={t('No products.')}
      actions={
        canEdit && (
          <>
            <ImportExcel
              title={t('Import products')}
              templateName="products-template"
              fields={PRODUCT_IMPORT}
              create={(r) =>
                post('/products', {
                  sku: r.sku,
                  name: r.name,
                  description: r.description ?? null,
                  ...(r.kind && { kind: r.kind.toLowerCase().replace(/ /g, '_') }),
                  category: r.category ?? null,
                  ...(r.uom && { uom: r.uom }),
                  ...(r.standardCost && { standardCost: r.standardCost }),
                  ...(r.costCurrency && { costCurrency: r.costCurrency.toUpperCase() }),
                  ...(r.leadTimeDays && { leadTimeDays: Math.round(Number(r.leadTimeDays)) }),
                })
              }
              onDone={reload}
            />
            <button className="primary" onClick={() => setCreating(true)}>
              <Icon name="plus" size={16} /> {t('New product')}
            </button>
          </>
        )
      }
      intro={
        creating && (
          <Card title={t('New product')}>
            <ProductForm
              onSaved={(p) => go(`/products/${p.id}`)}
              onCancel={() => setCreating(false)}
            />
          </Card>
        )
      }
    />
  );
}

const PRODUCT_IMPORT: ImportField[] = [
  {
    key: 'sku',
    label: 'SKU',
    required: true,
    aliases: ['Part number', 'Model'],
    example: 'LED-P2.5-IN',
  },
  {
    key: 'name',
    label: 'Name',
    required: true,
    aliases: ['Description short'],
    example: 'Indoor LED module P2.5',
  },
  { key: 'description', label: 'Description' },
  { key: 'kind', label: 'Kind', example: 'component' },
  { key: 'category', label: 'Category', example: 'LED display' },
  { key: 'uom', label: 'UoM', aliases: ['Unit'], example: 'pcs' },
  {
    key: 'standardCost',
    label: 'Purchase cost',
    kind: 'number',
    aliases: ['Cost', 'Unit cost'],
    example: '42.50',
  },
  { key: 'costCurrency', label: 'Cost currency', aliases: ['Currency'], example: 'USD' },
  { key: 'leadTimeDays', label: 'Lead time (days)', kind: 'number', example: '28' },
];

function ProductForm({
  product,
  onSaved,
  onCancel,
}: {
  product?: Product;
  onSaved: (p: Product) => void;
  onCancel: () => void;
}) {
  const [f, setF] = useState({
    sku: product?.sku ?? '',
    name: product?.name ?? '',
    description: product?.description ?? '',
    kind: product?.kind ?? 'component',
    category: product?.category ?? '',
    uom: product?.uom ?? 'EA',
    standardCost: plain(product?.standard_cost),
    costCurrency: product?.cost_currency ?? 'USD',
    supplierDiscountPct: plain(product?.supplier_discount_pct ?? '0'),
    leadTimeDays: product?.lead_time_days != null ? String(product.lead_time_days) : '',
    status: product?.status ?? 'active',
    tracking: product?.tracking ?? 'none',
    requiresInspection: product?.requires_inspection ? 'yes' : 'no',
    barcode: product?.barcode ?? '',
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));
  const action = useAction();
  const nul = (v: string) => (v.trim() ? v.trim() : null);
  return (
    <div className="form">
      <div className="grid">
        <Field label="SKU / model">
          <input value={f.sku} onChange={set('sku')} />
        </Field>
        <Field label="Name" wide>
          <input value={f.name} onChange={set('name')} />
        </Field>
        <Field label="Kind">
          <select value={f.kind} onChange={set('kind')}>
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {labelOf(k)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Category">
          <input value={f.category} onChange={set('category')} />
        </Field>
        <Field label="Unit of measure">
          <input value={f.uom} onChange={set('uom')} placeholder="EA, m2, SET…" />
        </Field>
        <Field label="Purchase cost (per unit)">
          <input value={f.standardCost} onChange={set('standardCost')} inputMode="decimal" />
        </Field>
        <Field label="Cost currency">
          <input value={f.costCurrency} onChange={set('costCurrency')} maxLength={3} />
        </Field>
        <Field label="Supplier discount %">
          <input
            value={f.supplierDiscountPct}
            onChange={set('supplierDiscountPct')}
            inputMode="decimal"
          />
        </Field>
        <Field label="Lead time (days)">
          <input value={f.leadTimeDays} onChange={set('leadTimeDays')} inputMode="numeric" />
        </Field>
        <Field label="Status">
          <select value={f.status} onChange={set('status')}>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
        </Field>
        <Field label="Stock tracking">
          <select value={f.tracking} onChange={set('tracking')}>
            <option value="none">Quantity only</option>
            <option value="lot">By lot / batch</option>
            <option value="serial">By serial number</option>
          </select>
        </Field>
        <Field label="Inspect on receipt">
          <select value={f.requiresInspection} onChange={set('requiresInspection')}>
            <option value="no">No</option>
            <option value="yes">Yes (goes to quarantine first)</option>
          </select>
        </Field>
        <Field label="Barcode (blank = SKU QR)">
          <input value={f.barcode} onChange={set('barcode')} />
        </Field>
        <Field label="Sales description (copied onto quotation lines)" wide>
          <textarea value={f.description} onChange={set('description')} rows={5} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.sku.trim() || !f.name.trim()}
          onClick={() =>
            action.run(async () => {
              const body = {
                sku: f.sku.trim(),
                name: f.name,
                description: nul(f.description),
                kind: f.kind,
                category: nul(f.category),
                uom: f.uom.trim() || 'EA',
                standardCost: nul(f.standardCost.replace(/,/g, '')),
                costCurrency: f.costCurrency.toUpperCase(),
                supplierDiscountPct: f.supplierDiscountPct || '0',
                leadTimeDays: f.leadTimeDays ? Number(f.leadTimeDays) : null,
                isManufactured: f.kind === 'finished_good' || f.kind === 'assembly',
                isPurchased: f.kind !== 'assembly',
                status: f.status,
                tracking: f.tracking,
                requiresInspection: f.requiresInspection === 'yes',
                barcode: nul(f.barcode),
              };
              const saved = product
                ? await api<Product>(`/products/${product.id}`, {
                    method: 'PATCH',
                    body: JSON.stringify(body),
                  })
                : await api<Product>('/products', { method: 'POST', body: JSON.stringify(body) });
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

export function ProductPage({
  id,
  canEdit,
  canBom,
}: {
  id: string;
  canEdit: boolean;
  canBom: boolean;
}) {
  const { data: p, error, reload } = useApi<ProductDetail>(`/products/${id}`);
  const [editing, setEditing] = useState(false);
  const action = useAction();
  if (!p) return <ErrorText error={error} />;
  const open = p.boms.find((b) => b.status === 'draft' || b.status === 'in_review');
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/products">← Products</Link>
      </div>
      <div className="toolbar">
        <h2>
          {p.sku} <span className="muted">{p.name}</span>
        </h2>
        <span className="grow" />
        {canEdit && !editing && <button onClick={() => setEditing(true)}>Edit</button>}
      </div>
      {editing ? (
        <Card title="Edit product">
          <ProductForm
            product={p}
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
            <dt>Kind</dt>
            <dd>{labelOf(p.kind)}</dd>
            <dt>Unit</dt>
            <dd>{p.uom}</dd>
            <dt>Purchase cost</dt>
            <dd>
              {p.standard_cost ? `${p.cost_currency} ${num(p.standard_cost)}` : '–'}
              {Number(p.supplier_discount_pct) > 0 && ` less ${plain(p.supplier_discount_pct)}%`}
            </dd>
            <dt>Unit cost (AED)</dt>
            <dd>
              {p.rolled_cost.unitCost ? money(p.rolled_cost.unitCost) : '–'}{' '}
              <span className="muted">
                {p.rolled_cost.source === 'bom'
                  ? 'rolled up from the released BoM'
                  : p.rolled_cost.source === 'missing'
                    ? `missing costs: ${p.rolled_cost.missing.join(', ')}`
                    : 'purchase cost after discount'}
              </span>
            </dd>
            <dt>Lead time</dt>
            <dd>{p.lead_time_days != null ? `${p.lead_time_days} days` : '–'}</dd>
            <dt>Stock tracking</dt>
            <dd>
              {{ none: 'Quantity only', lot: 'By lot', serial: 'By serial number' }[p.tracking] ??
                p.tracking}
              {p.requires_inspection && ' · inspected on receipt'}{' '}
              <a href={`#/labels/product/${p.id}`}>Print label</a>
            </dd>
          </dl>
          {p.description && <p className="pre small">{p.description}</p>}
        </Card>
      )}
      {p.kind !== 'service' && p.kind !== 'raw_material' && (
        <Card
          title="Bill of material revisions"
          actions={
            canBom &&
            !open && (
              <button
                onClick={() =>
                  action.run(async () => {
                    const b = await api<{ id: string }>(`/products/${id}/boms`, {
                      method: 'POST',
                      body: JSON.stringify({}),
                    });
                    go(`/boms/${b.id}`);
                  })
                }
              >
                New revision
              </button>
            )
          }
        >
          <ErrorText error={action.error} />
          <table>
            <tbody>
              {p.boms.map((b) => (
                <tr key={b.id} className="click" onClick={() => go(`/boms/${b.id}`)}>
                  <td>Rev {b.revision}</td>
                  <td>
                    <Status value={b.status} />
                  </td>
                  <td>{b.line_count} lines</td>
                  <td className="muted">
                    {b.released_at
                      ? `Released ${date(b.released_at)} by ${b.released_by_name}`
                      : `Created ${date(b.created_at)}`}
                  </td>
                  <td className="muted">{b.change_summary}</td>
                </tr>
              ))}
              {!p.boms.length && (
                <tr>
                  <td className="muted">No bill of material yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </Card>
      )}
      {p.used_in.length > 0 && (
        <Card title="Used in">
          <table>
            <tbody>
              {p.used_in.map((u, i) => (
                <tr key={i} className="click" onClick={() => go(`/products/${u.id}`)}>
                  <td>{u.sku}</td>
                  <td>{u.name}</td>
                  <td>
                    Rev {u.revision} <Status value={u.status} />
                  </td>
                  <td className="num">× {num(u.quantity)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <RecordTimeline entityType="product" entityId={id} />
    </section>
  );
}

interface DraftLine {
  componentProductId: string;
  quantity: string;
  scrapPct: string;
  reference: string;
}

export function BomPage({
  id,
  canEdit,
  canRelease,
}: {
  id: string;
  canEdit: boolean;
  canRelease: boolean;
}) {
  const { data: b, error, reload, setData } = useApi<Bom>(`/boms/${id}`);
  const products = useApi<Product[]>(canEdit ? '/products?status=active' : null);
  const [draft, setDraft] = useState<DraftLine[] | null>(null);
  const [base, setBase] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const action = useAction();
  if (!b) return <ErrorText error={error} />;
  const editable = canEdit && b.status === 'draft';
  const lines: DraftLine[] =
    draft ??
    b.lines.map((l) => ({
      componentProductId: l.component_product_id,
      quantity: plain(l.quantity),
      scrapPct: plain(l.scrap_pct),
      reference: l.reference ?? '',
    }));
  const update = (i: number, patch: Partial<DraftLine>) =>
    setDraft(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const dirty = draft !== null || base !== null || summary !== null;
  const save = () =>
    action.run(async () => {
      const saved = await api<Bom>(`/boms/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          ...(base !== null && { baseQuantity: base }),
          ...(summary !== null && { changeSummary: summary || null }),
          lines: lines
            .filter((l) => l.componentProductId)
            .map((l) => ({
              componentProductId: l.componentProductId,
              quantity: l.quantity,
              scrapPct: l.scrapPct || '0',
              reference: l.reference || null,
            })),
        }),
      });
      setData(saved);
      setDraft(null);
      setBase(null);
      setSummary(null);
    });
  const act = (path: string) =>
    action.run(async () => {
      if (dirty) await save();
      setData(await api<Bom>(`/boms/${id}/${path}`, { method: 'POST', body: '{}' }));
    });
  const candidates =
    products.data?.filter((p) => p.id !== b.product_id && p.kind !== 'service') ?? [];
  return (
    <section className="page">
      <div className="toolbar">
        <Link to={`/products/${b.product_id}`}>← {b.product_sku}</Link>
      </div>
      <div className="toolbar">
        <h2>
          BoM {b.product_sku} <span className="muted">Rev {b.revision}</span>
        </h2>
        <Status value={b.status} />
        <span className="grow" />
        {editable && (
          <>
            <button onClick={save} disabled={action.busy || !dirty}>
              Save
            </button>
            <button className="primary" onClick={() => act('submit')} disabled={action.busy}>
              Submit for review
            </button>
          </>
        )}
        {canEdit && b.status === 'in_review' && (
          <button onClick={() => act('withdraw')} disabled={action.busy}>
            Withdraw
          </button>
        )}
        {canRelease && b.status === 'approved' && (
          <button className="primary" onClick={() => act('release')} disabled={action.busy}>
            Release
          </button>
        )}
      </div>
      <p className="muted">
        Draft → Review (approval rule "Bill of material") → Approved → Released. Releasing makes
        this the product's current structure and the previous released revision obsolete.
      </p>
      <ErrorText error={action.error} />
      <Card>
        <dl className="facts">
          <dt>Quantities per</dt>
          <dd>
            {editable ? (
              <input
                value={base ?? plain(b.base_quantity)}
                onChange={(e) => setBase(e.target.value)}
                size={6}
              />
            ) : (
              num(b.base_quantity)
            )}{' '}
            {b.product_uom}
          </dd>
          <dt>Change summary</dt>
          <dd>
            {editable ? (
              <input
                value={summary ?? b.change_summary ?? ''}
                onChange={(e) => setSummary(e.target.value)}
                size={50}
              />
            ) : (
              (b.change_summary ?? '–')
            )}
          </dd>
          <dt>Unit cost (AED)</dt>
          <dd>
            {b.rolled_cost.unitCost ? money(b.rolled_cost.unitCost) : '–'}
            {b.rolled_cost.missing.length > 0 && (
              <span className="muted"> missing costs: {b.rolled_cost.missing.join(', ')}</span>
            )}
          </dd>
          {b.released_at && (
            <>
              <dt>Released</dt>
              <dd>
                {date(b.released_at)} by {b.released_by_name}
              </dd>
            </>
          )}
          {b.approval_request && (
            <>
              <dt>Review</dt>
              <dd>
                <Status value={b.approval_request.status} /> submitted{' '}
                {date(b.approval_request.submitted_at)}
              </dd>
            </>
          )}
        </dl>
      </Card>
      <Card title="Components">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Component</th>
              <th className="num">Quantity</th>
              <th className="num">Scrap %</th>
              <th>Reference</th>
              {editable && <th />}
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => {
              const info = b.lines.find((x) => x.component_product_id === l.componentProductId);
              const p = candidates.find((x) => x.id === l.componentProductId);
              return (
                <tr key={i}>
                  <td>{(i + 1) * 10}</td>
                  <td>
                    {editable ? (
                      <select
                        value={l.componentProductId}
                        onChange={(e) => update(i, { componentProductId: e.target.value })}
                      >
                        <option value="">Choose component…</option>
                        {candidates.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.sku} · {c.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <>
                        <strong>{info?.sku}</strong> {info?.name}
                      </>
                    )}
                  </td>
                  <td className="num">
                    {editable ? (
                      <input
                        value={l.quantity}
                        onChange={(e) => update(i, { quantity: e.target.value })}
                        size={6}
                      />
                    ) : (
                      num(l.quantity)
                    )}{' '}
                    {(p ?? info)?.uom}
                  </td>
                  <td className="num">
                    {editable ? (
                      <input
                        value={l.scrapPct}
                        onChange={(e) => update(i, { scrapPct: e.target.value })}
                        size={4}
                      />
                    ) : (
                      num(l.scrapPct)
                    )}
                  </td>
                  <td>
                    {editable ? (
                      <input
                        value={l.reference}
                        onChange={(e) => update(i, { reference: e.target.value })}
                      />
                    ) : (
                      l.reference
                    )}
                  </td>
                  {editable && (
                    <td className="actions">
                      <button onClick={() => setDraft(lines.filter((_, j) => j !== i))}>
                        Remove
                      </button>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
        {editable && (
          <button
            onClick={() =>
              setDraft([
                ...lines,
                { componentProductId: '', quantity: '1', scrapPct: '0', reference: '' },
              ])
            }
          >
            Add component
          </button>
        )}
      </Card>
      <Card title="Full structure (all levels, per one unit)">
        <table>
          <tbody>
            {b.tree.map((r, i) => (
              <tr key={i}>
                <td style={{ paddingLeft: 10 + (r.level - 1) * 24 }}>
                  <strong>{r.sku}</strong> {r.name}
                  {r.released_revision && (
                    <span className="muted"> (Rev {r.released_revision})</span>
                  )}
                </td>
                <td className="num">
                  {num(r.extended_quantity)} {r.uom}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {!editable && b.status === 'draft' && (
        <p className="muted">Only engineers can edit this revision.</p>
      )}
      {(b.status === 'released' || b.status === 'obsolete') && (
        <p className="muted">
          This revision is frozen. To change the structure, create a new revision from the product
          page.
        </p>
      )}
      <button className="link" onClick={() => void reload()}>
        Refresh
      </button>
    </section>
  );
}
