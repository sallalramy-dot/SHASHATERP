import { useState } from 'react';
import { UNIT_LABELS, UNITS, type Unit } from '@shashat/shared';
import { RecordTimeline } from './Timeline';
import { api, can } from './api';
import { ask, confirmAction, toast } from './feedback';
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
  /** SHA-ITM-00001: permanent ERP item code. */
  item_code: string;
  sku: string;
  name: string;
  description: string | null;
  kind: string;
  category: string | null;
  uom: string;
  uom_legacy: string | null;
  is_purchased: boolean;
  is_manufactured: boolean;
  /** Supplier price per unit in cost_currency, before the supplier discount. */
  purchase_price: string | null;
  cost_currency: string;
  supplier_discount_pct: string;
  /** Standard cost per unit in the company currency (Manufacturing). */
  standard_cost: string | null;
  standard_cost_note: string | null;
  standard_cost_set_at: string | null;
  brand: string | null;
  mpn: string | null;
  family: string | null;
  part_revision: string | null;
  part_number: string | null;
  software_version: string | null;
  duplicate_of: string | null;
  lead_time_days: number | null;
  status: string;
  tracking: string;
  requires_inspection: boolean;
  barcode: string | null;
  released_revision?: number | null;
  possible_duplicates?: number;
}
interface RolledCost {
  unitCost: string | null;
  source: 'bom' | 'standard_cost' | 'purchase_price' | 'missing';
  currency: string;
  missing: string[];
}
export interface ItemMasterLists {
  families: {
    code: string;
    name: string;
    is_software: boolean;
    is_active: boolean;
    next_seq: number;
    product_count: string;
  }[];
  categories: { name: string; is_active: boolean; product_count: string }[];
  units: Unit[];
}

/** Bought-in goods carry brand + manufacturer part number (not services). */
const boughtIn = (p: Pick<Product, 'is_purchased' | 'is_manufactured' | 'kind'>) =>
  p.is_purchased && !p.is_manufactured && p.kind !== 'service';

/** What prints on a quotation as the part number of an item. */
export function partNo(p: Pick<Product, 'part_number' | 'brand' | 'mpn'>) {
  return p.part_number ?? (p.brand && p.mpn ? `${p.brand} ${p.mpn}` : null);
}

/** Clean-up checks for the item master (ENG-1), one per hidden filter column. */
const CHECKS: {
  key: string;
  label: string;
  issue: (p: Product) => boolean;
}[] = [
  {
    key: 'chk_brand',
    label: 'Brand / part no. missing',
    issue: (p) => boughtIn(p) && (!p.brand || !p.mpn),
  },
  {
    key: 'chk_part',
    label: 'No SHASHAT part number',
    issue: (p) => p.is_manufactured && !p.part_number,
  },
  {
    key: 'chk_std',
    label: 'No standard cost',
    issue: (p) => p.is_manufactured && p.kind !== 'service' && p.standard_cost === null,
  },
  { key: 'chk_unit', label: 'Unit to check', issue: (p) => !!p.uom_legacy },
  { key: 'chk_cat', label: 'No category', issue: (p) => !p.category },
  { key: 'chk_dup', label: 'Possible duplicate', issue: (p) => (p.possible_duplicates ?? 0) > 0 },
];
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
  standard_cost_set_by_name: string | null;
  duplicate_of_item_code: string | null;
  duplicate_of_sku: string | null;
  family_name: string | null;
  family_is_software: boolean | null;
  duplicate_candidates: {
    id: string;
    item_code: string;
    sku: string;
    name: string;
    kind: string;
    reason: string;
  }[];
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
  item_code: string;
  name: string;
  uom: string;
  quantity: string;
  scrap_pct: string;
  reference: string | null;
  notes: string | null;
  purchase_price: string | null;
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
    {
      key: 'item_code',
      label: t('Item code'),
      value: (p) => p.item_code,
      render: (p) => <strong>{p.item_code}</strong>,
    },
    { key: 'sku', label: t('SKU / model'), value: (p) => p.sku },
    {
      key: 'name',
      label: t('Name'),
      value: (p) => p.name,
      edit: { save: (p, v) => saveField(`/products/${p.id}`, 'name')(v) },
    },
    { key: 'part', label: t('Part number'), value: (p) => partNo(p) ?? '' },
    {
      key: 'source',
      label: t('Source'),
      value: (p) => (p.is_manufactured ? 'Made by SHASHAT' : 'Bought in'),
      facet: true,
      hidden: true,
    },
    { key: 'kind', label: t('Kind'), value: (p) => labelOf(p.kind), facet: true },
    {
      key: 'category',
      label: t('Category'),
      value: (p) => p.category ?? '',
      facet: true,
      hidden: true,
    },
    { key: 'uom', label: t('Unit'), value: (p) => p.uom },
    {
      key: 'cost',
      label: t('Purchase price'),
      value: (p) => p.purchase_price,
      kind: 'number',
      render: (p) => (p.purchase_price ? `${p.cost_currency} ${num(p.purchase_price)}` : '–'),
      edit: {
        type: 'number',
        raw: (p) => p.purchase_price ?? '',
        save: (p, v) => saveField(`/products/${p.id}`, 'purchasePrice', 'decimal')(v),
      },
    },
    {
      key: 'std',
      label: t('Standard cost'),
      value: (p) => p.standard_cost,
      kind: 'number',
      hidden: true,
      render: (p) => (p.standard_cost ? money(p.standard_cost) : '–'),
    },
    ...CHECKS.map((c): Column<Product> => ({
      key: c.key,
      label: t(c.label),
      value: (p) => (c.issue(p) ? t('Yes') : ''),
      facet: true,
      hidden: true,
    })),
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
        ...CHECKS.map((c) => ({
          name: `${t('Clean-up')}: ${t(c.label).toLowerCase()}`,
          state: { filters: { [c.key]: [t('Yes')], status: ['active'] } },
        })),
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
                  ...(r.brand && { brand: r.brand }),
                  ...(r.mpn && { mpn: r.mpn }),
                  ...(r.family && {
                    family: r.family.toUpperCase(),
                    isManufactured: true,
                    isPurchased: false,
                  }),
                  ...(r.purchasePrice && { purchasePrice: r.purchasePrice }),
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
    aliases: ['Model'],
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
  { key: 'category', label: 'Category', example: 'Audio & AV' },
  { key: 'uom', label: 'Unit', aliases: ['UoM'], example: 'pcs' },
  { key: 'brand', label: 'Brand', example: 'Shure' },
  {
    key: 'mpn',
    label: 'Manufacturer part number',
    aliases: ['MPN', 'Part number'],
    example: 'MXA910W-US',
  },
  { key: 'family', label: 'Family (own products)', aliases: ['Family'], example: 'LAWN' },
  {
    key: 'purchasePrice',
    label: 'Purchase price',
    kind: 'number',
    aliases: ['Cost', 'Unit cost', 'Purchase cost'],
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
  const lists = useApi<ItemMasterLists>('/item-master');
  const [f, setF] = useState({
    sku: product?.sku ?? '',
    name: product?.name ?? '',
    description: product?.description ?? '',
    kind: product?.kind ?? 'component',
    source: product ? (product.is_manufactured ? 'made' : 'bought') : 'bought',
    category: product?.category ?? '',
    uom: product?.uom ?? 'pcs',
    brand: product?.brand ?? '',
    mpn: product?.mpn ?? '',
    family: product?.family ?? '',
    partNumber: '',
    softwareVersion: product?.software_version ?? '',
    purchasePrice: plain(product?.purchase_price),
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
  const made = f.source === 'made';
  const family = lists.data?.families.find((x) => x.code === f.family);
  const categories = (lists.data?.categories ?? []).filter(
    (c) => c.is_active || c.name === product?.category,
  );
  return (
    <div className="form">
      <div className="grid">
        {product && (
          <Field label="Item code">
            <input value={product.item_code} disabled />
          </Field>
        )}
        <Field label="SKU / model">
          <input value={f.sku} onChange={set('sku')} />
        </Field>
        <Field label="Name" wide>
          <input value={f.name} onChange={set('name')} />
        </Field>
        <Field label="Source">
          <select value={f.source} onChange={set('source')}>
            <option value="bought">Bought in</option>
            <option value="made">Made by SHASHAT (own product)</option>
          </select>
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
        {made ? (
          <>
            <Field label="Family">
              <select value={f.family} onChange={set('family')}>
                <option value="">Choose…</option>
                {(lists.data?.families ?? [])
                  .filter((x) => x.is_active || x.code === product?.family)
                  .map((x) => (
                    <option key={x.code} value={x.code}>
                      {x.code} · {x.name}
                    </option>
                  ))}
              </select>
            </Field>
            <Field
              label={
                product?.part_number
                  ? `Part number (now ${product.part_number})`
                  : 'Part number (blank = next free)'
              }
            >
              <input
                value={f.partNumber}
                onChange={set('partNumber')}
                placeholder={
                  product?.part_number
                    ? ''
                    : family?.is_software
                      ? `${f.family}-0001`
                      : `${f.family || 'LAWN'}-0012-A`
                }
              />
            </Field>
            {family?.is_software && (
              <Field label="Software version">
                <input value={f.softwareVersion} onChange={set('softwareVersion')} />
              </Field>
            )}
          </>
        ) : (
          <>
            <Field label="Brand">
              <input value={f.brand} onChange={set('brand')} />
            </Field>
            <Field label="Manufacturer part number">
              <input value={f.mpn} onChange={set('mpn')} />
            </Field>
          </>
        )}
        <Field label="Category">
          <select value={f.category} onChange={set('category')}>
            <option value="">–</option>
            {categories.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Unit">
          <select value={f.uom} onChange={set('uom')}>
            {UNITS.map((u) => (
              <option key={u} value={u}>
                {UNIT_LABELS[u]}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label={
            made
              ? 'Cost from costing sheets (until a standard cost is set)'
              : 'Purchase price (per unit)'
          }
        >
          <input value={f.purchasePrice} onChange={set('purchasePrice')} inputMode="decimal" />
        </Field>
        <Field label="Currency">
          <input value={f.costCurrency} onChange={set('costCurrency')} maxLength={3} />
        </Field>
        {!made && (
          <Field label="Supplier discount %">
            <input
              value={f.supplierDiscountPct}
              onChange={set('supplierDiscountPct')}
              inputMode="decimal"
            />
          </Field>
        )}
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
      {product?.uom_legacy && (
        <p className="flag warn small">
          The unit was &ldquo;{product.uom_legacy}&rdquo; before the fixed list and became{' '}
          {product.uom}. Check it and save.
        </p>
      )}
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.sku.trim() || !f.name.trim()}
          onClick={() =>
            action.run(async () => {
              // Brand and part number are sent only when filled or changed, so an
              // imported item can still be edited before its clean-up.
              const changed = (k: 'brand' | 'mpn') => (product?.[k] ?? '') !== f[k].trim();
              const body = {
                sku: f.sku.trim(),
                name: f.name,
                description: nul(f.description),
                kind: f.kind,
                category: nul(f.category),
                uom: f.uom,
                purchasePrice: nul(f.purchasePrice.replace(/,/g, '')),
                costCurrency: f.costCurrency.toUpperCase(),
                supplierDiscountPct: made ? '0' : f.supplierDiscountPct || '0',
                leadTimeDays: f.leadTimeDays ? Number(f.leadTimeDays) : null,
                isManufactured: made,
                isPurchased: !made,
                ...(!made && (changed('brand') || !product) && { brand: nul(f.brand) }),
                ...(!made && (changed('mpn') || !product) && { mpn: nul(f.mpn) }),
                ...(made && { family: f.family || null }),
                ...(!made && product?.family && { family: null }),
                ...(made && f.partNumber.trim() && { partNumber: f.partNumber.trim() }),
                ...(made && family?.is_software && { softwareVersion: nul(f.softwareVersion) }),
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
  const canStandard = can('engineering.standard_cost.manage');
  const setStandardCost = () =>
    action.run(async () => {
      const value = await ask('Standard cost', {
        label: 'Standard cost per unit in the company currency (blank to clear)',
        initial: plain(p.standard_cost),
      });
      if (value === null) return;
      const note = await ask('What is the cost based on?', {
        label: 'Basis (for Finance to review), e.g. "BoM rev 3 + 2.5 h assembly"',
        required: true,
        initial: p.standard_cost_note ?? '',
      });
      if (!note) return;
      await api(`/products/${id}/standard-cost`, {
        method: 'PUT',
        body: JSON.stringify({ standardCost: value.trim().replace(/,/g, '') || null, note }),
      });
      toast('Standard cost saved');
      await reload();
    });
  const markDuplicate = (keep: { id: string; item_code: string }) =>
    action.run(async () => {
      const ok = await confirmAction(`Mark ${p.item_code} as a duplicate of ${keep.item_code}?`, {
        body: `${p.item_code} becomes inactive. Documents that already use it keep it; new work uses ${keep.item_code}.`,
        confirm: 'Mark as duplicate',
      });
      if (!ok) return;
      await api(`/products/${id}/duplicate-of`, {
        method: 'POST',
        body: JSON.stringify({ keepId: keep.id }),
      });
      toast(`${p.item_code} marked as a duplicate of ${keep.item_code}`);
      await reload();
    });
  const notDuplicate = () =>
    action.run(async () => {
      await api(`/products/${id}/duplicate-of`, {
        method: 'POST',
        body: JSON.stringify({ keepId: null }),
      });
      await reload();
    });
  const costSource: Record<RolledCost['source'], string> = {
    bom: 'rolled up from the released BoM',
    standard_cost: 'standard cost',
    purchase_price: p.is_manufactured
      ? 'cost from the costing sheets (no standard cost yet)'
      : 'purchase price after discount',
    missing: `missing costs: ${p.rolled_cost.missing.join(', ')}`,
  };
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/products">← Products</Link>
      </div>
      <div className="toolbar">
        <h2>
          {p.item_code} <span className="muted">{p.sku}</span>
        </h2>
        <span className="grow" />
        {canEdit && !editing && <button onClick={() => setEditing(true)}>Edit</button>}
      </div>
      {p.duplicate_of && (
        <p className="flag warn">
          Duplicate of{' '}
          <Link to={`/products/${p.duplicate_of}`}>
            {p.duplicate_of_item_code} {p.duplicate_of_sku}
          </Link>
          : inactive, kept for the documents that already use it.{' '}
          {canEdit && (
            <button className="link" onClick={notDuplicate} disabled={action.busy}>
              Not a duplicate
            </button>
          )}
        </p>
      )}
      <ErrorText error={action.error} />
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
        <Card title={p.name}>
          <dl className="facts">
            <dt>Item code</dt>
            <dd>{p.item_code}</dd>
            <dt>Source</dt>
            <dd>
              {p.is_manufactured ? 'Made by SHASHAT' : 'Bought in'} · {labelOf(p.kind)}
              {p.category && ` · ${p.category}`}
            </dd>
            {p.is_manufactured ? (
              <>
                <dt>Part number</dt>
                <dd>
                  {p.part_number ?? <span className="status status-warn">Not assigned</span>}
                  {p.family_name && <span className="muted"> {p.family_name}</span>}
                </dd>
                {p.family_is_software && (
                  <>
                    <dt>Software version</dt>
                    <dd>{p.software_version ?? '–'}</dd>
                  </>
                )}
              </>
            ) : (
              <>
                <dt>Brand · part number</dt>
                <dd>
                  {p.brand && p.mpn ? (
                    `${p.brand} · ${p.mpn}`
                  ) : boughtIn(p) ? (
                    <span className="status status-warn">Missing</span>
                  ) : (
                    '–'
                  )}
                </dd>
              </>
            )}
            <dt>Unit</dt>
            <dd>
              {p.uom}
              {p.uom_legacy && (
                <span className="muted"> (was &ldquo;{p.uom_legacy}&rdquo;: check)</span>
              )}
            </dd>
            <dt>{p.is_manufactured ? 'Cost from costing sheets' : 'Purchase price'}</dt>
            <dd>
              {p.purchase_price ? `${p.cost_currency} ${num(p.purchase_price)}` : '–'}
              {Number(p.supplier_discount_pct) > 0 && ` less ${plain(p.supplier_discount_pct)}%`}
            </dd>
            {p.kind !== 'service' && (
              <>
                <dt>Standard cost</dt>
                <dd>
                  {p.standard_cost !== null ? money(p.standard_cost) : '–'}
                  {p.standard_cost_set_at && (
                    <span className="muted">
                      {' '}
                      {p.standard_cost_note} · {p.standard_cost_set_by_name},{' '}
                      {date(p.standard_cost_set_at)}
                    </span>
                  )}{' '}
                  {canStandard && (
                    <button className="link" onClick={setStandardCost} disabled={action.busy}>
                      {p.standard_cost !== null ? 'Change' : 'Set'}
                    </button>
                  )}
                </dd>
              </>
            )}
            <dt>Unit cost ({p.rolled_cost.currency})</dt>
            <dd>
              {p.rolled_cost.unitCost ? money(p.rolled_cost.unitCost) : '–'}{' '}
              <span className="muted">{costSource[p.rolled_cost.source]}</span>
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
      {p.duplicate_candidates.length > 0 && (
        <Card title="Possible duplicates">
          <p className="muted small">
            These items look like the same item. Keep one and mark the others as its duplicates.
          </p>
          <table>
            <tbody>
              {p.duplicate_candidates.map((d) => (
                <tr key={d.id}>
                  <td>
                    <Link to={`/products/${d.id}`}>{d.item_code}</Link>
                  </td>
                  <td>{d.sku}</td>
                  <td>{d.name}</td>
                  <td className="muted">{d.reason}</td>
                  <td>
                    {canEdit && (
                      <button onClick={() => markDuplicate(d)} disabled={action.busy}>
                        Keep {d.item_code} instead
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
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

/**
 * Item master settings: the families of SHASHAT's own products (each holds a
 * part number series) and the category list. Units are a fixed list.
 */
export function ItemMasterSettings({ canManage }: { canManage: boolean }) {
  const { data, error, reload } = useApi<ItemMasterLists>('/item-master');
  const action = useAction();
  const [family, setFamily] = useState({ code: '', name: '', isSoftware: 'no' });
  const [category, setCategory] = useState('');
  if (!data) return <ErrorText error={error} />;
  const send = (path: string, method: 'POST' | 'PATCH', body: object) =>
    action.run(async () => {
      await api(path, { method, body: JSON.stringify(body) });
      await reload();
    });
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/products">{`← ${t('Products')}`}</Link>
      </div>
      <div className="toolbar">
        <h2>{t('Item master settings')}</h2>
      </div>
      <ErrorText error={action.error} />
      <Card title={t('Families of own products')}>
        <p className="muted small">
          {t(
            'Each family holds a part number series FAMILY-NNNN-REV (LAWN-0012-A). Software families have no revision letter; the version is a field.',
          )}
        </p>
        <table>
          <thead>
            <tr>
              <th>{t('Code')}</th>
              <th>{t('Name')}</th>
              <th>{t('Software')}</th>
              <th className="num">{t('Items')}</th>
              <th>{t('Next number')}</th>
              <th>{t('Status')}</th>
            </tr>
          </thead>
          <tbody>
            {data.families.map((f) => (
              <tr key={f.code}>
                <td>
                  <strong>{f.code}</strong>
                </td>
                <td>{f.name}</td>
                <td>{f.is_software ? t('Yes') : t('No')}</td>
                <td className="num">{f.product_count}</td>
                <td className="muted">
                  {f.code}-{String(f.next_seq).padStart(4, '0')}
                  {f.is_software ? '' : '-A'}
                </td>
                <td>
                  <Status value={f.is_active ? 'active' : 'inactive'} />{' '}
                  {canManage && (
                    <button
                      className="link"
                      disabled={action.busy}
                      onClick={() =>
                        send(`/item-master/families/${f.code}`, 'PATCH', { isActive: !f.is_active })
                      }
                    >
                      {f.is_active ? t('Deactivate') : t('Activate')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {canManage && (
          <div className="grid">
            <Field label={t('New family code (4 letters)')}>
              <input
                value={family.code}
                maxLength={4}
                onChange={(e) => setFamily({ ...family, code: e.target.value.toUpperCase() })}
              />
            </Field>
            <Field label={t('Name')}>
              <input
                value={family.name}
                onChange={(e) => setFamily({ ...family, name: e.target.value })}
              />
            </Field>
            <Field label={t('Software')}>
              <select
                value={family.isSoftware}
                onChange={(e) => setFamily({ ...family, isSoftware: e.target.value })}
              >
                <option value="no">{t('No')}</option>
                <option value="yes">{t('Yes')}</option>
              </select>
            </Field>
            <div className="buttons">
              <button
                className="primary"
                disabled={action.busy || !/^[A-Z]{4}$/.test(family.code) || !family.name.trim()}
                onClick={() => {
                  send('/item-master/families', 'POST', {
                    code: family.code,
                    name: family.name.trim(),
                    isSoftware: family.isSoftware === 'yes',
                  });
                  setFamily({ code: '', name: '', isSoftware: 'no' });
                }}
              >
                {t('Add family')}
              </button>
            </div>
          </div>
        )}
      </Card>
      <Card title={t('Categories')}>
        <table>
          <tbody>
            {data.categories.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td className="num">{c.product_count}</td>
                <td>
                  <Status value={c.is_active ? 'active' : 'inactive'} />{' '}
                  {canManage && (
                    <button
                      className="link"
                      disabled={action.busy}
                      onClick={() =>
                        send(`/item-master/categories/${encodeURIComponent(c.name)}`, 'PATCH', {
                          isActive: !c.is_active,
                        })
                      }
                    >
                      {c.is_active ? t('Deactivate') : t('Activate')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {canManage && (
          <div className="grid">
            <Field label={t('New category')}>
              <input value={category} onChange={(e) => setCategory(e.target.value)} />
            </Field>
            <div className="buttons">
              <button
                className="primary"
                disabled={action.busy || !category.trim()}
                onClick={() => {
                  send('/item-master/categories', 'POST', { name: category.trim() });
                  setCategory('');
                }}
              >
                {t('Add category')}
              </button>
            </div>
          </div>
        )}
      </Card>
      <Card title={t('Units of measure')}>
        <p className="muted">
          {t('A fixed list agreed on 3 Dec 2026')}:{' '}
          {data.units.map((u) => UNIT_LABELS[u]).join(', ')}
        </p>
      </Card>
    </section>
  );
}
