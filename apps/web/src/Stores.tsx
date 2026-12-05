import QRCode from 'qrcode';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, authHeaders, can } from './api';
import { DeliveryActions, DeliveryStatus, type GoodsIssueRow } from './Deliveries';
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
  type Location,
  money,
  num,
  openPdf,
  plain,
  post,
  Status,
  useAction,
  useApi,
  useProducts,
  useWarehouses,
  type Warehouse,
} from './ui';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SummaryRow {
  product_id: string;
  warehouse_id: string;
  warehouse_code: string;
  sku: string;
  product_name: string;
  uom: string;
  on_hand: string;
  quarantine: string;
  rejected: string;
  reserved: string;
  available: string;
  on_order: string;
  average_cost?: string;
  value?: string;
}
interface Balance {
  product_id: string;
  location_id: string;
  lot_id: string | null;
  quantity: string;
  sku: string;
  product_name: string;
  uom: string;
  tracking: 'none' | 'lot' | 'serial';
  location_code: string;
  location_kind: string;
  warehouse_id: string;
  warehouse_code: string;
  lot_no: string | null;
  expiry_date: string | null;
  average_cost?: string;
  value?: string;
}
interface Move {
  id: string;
  moved_at: string;
  move_type: string;
  sku: string;
  product_name: string;
  from_location: string | null;
  to_location: string | null;
  quantity: string;
  uom: string;
  unit_cost?: string;
  value?: string;
  source_type: string;
  source_id: string;
  source_number: string | null;
  lot_no: string | null;
  serial_no: string | null;
  reason: string | null;
  project_reference: string | null;
  created_by_name: string | null;
}
interface SerialRow {
  id: string;
  serial_no: string;
  status: string;
  sku: string;
  product_id: string;
  product_name: string;
  location: string | null;
  location_id: string | null;
  lot_no: string | null;
  sales_order_number: string | null;
  supplier_name?: string | null;
}
interface LotRow {
  id: string;
  lot_no: string;
  sku: string;
  supplier_lot: string | null;
  expiry_date: string | null;
  supplier_name: string | null;
  on_hand: string;
  created_at: string;
}

/** Where a ledger line came from, as a link to its document. */
function SourceLink({ m }: { m: Pick<Move, 'source_type' | 'source_id' | 'source_number'> }) {
  const to: Record<string, string> = {
    goods_receipt: '/goods-receipts',
    stock_adjustment: '/stock-adjustments',
  };
  const label = m.source_number ?? labelOf(m.source_type);
  return to[m.source_type] ? (
    <Link to={`${to[m.source_type]}/${m.source_id}`}>{label}</Link>
  ) : (
    <>{label}</>
  );
}

function MovesTable({ moves }: { moves: Move[] }) {
  const costs = moves.some((m) => m.value !== undefined);
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Type</th>
            <th>Item</th>
            <th>From</th>
            <th>To</th>
            <th className="num">Qty</th>
            {costs && <th className="num">Value (AED)</th>}
            <th>Document</th>
            <th>By</th>
          </tr>
        </thead>
        <tbody>
          {moves.map((m) => (
            <tr key={m.id}>
              <td>{new Date(m.moved_at).toLocaleString('en-GB')}</td>
              <td>{labelOf(m.move_type)}</td>
              <td>
                <strong>{m.sku}</strong>
                {m.lot_no && <div className="muted small">lot {m.lot_no}</div>}
                {m.serial_no && <div className="muted small">S/N {m.serial_no}</div>}
              </td>
              <td>{m.from_location ?? <span className="muted">in</span>}</td>
              <td>{m.to_location ?? <span className="muted">out</span>}</td>
              <td className="num">
                {num(m.quantity)} {m.uom}
              </td>
              {costs && <td className="num">{money(m.value)}</td>}
              <td>
                <SourceLink m={m} />
                {m.reason && <div className="muted small">{m.reason}</div>}
              </td>
              <td>{m.created_by_name ?? '–'}</td>
            </tr>
          ))}
          {moves.length === 0 && (
            <tr>
              <td colSpan={9} className="muted">
                No movements.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stock enquiry and scanning
// ---------------------------------------------------------------------------

type ScanResult =
  | {
      type: 'location';
      location: { code: string; warehouse_code: string; kind: string };
      stock: Balance[];
    }
  | { type: 'product'; product: { sku: string; name: string }; stock: SummaryRow[] }
  | {
      type: 'lot';
      lot: { lot_no: string; sku: string; expiry_date: string | null };
      stock: Balance[];
    }
  | { type: 'serial'; serial: SerialRow & { history: Move[] } };

function ScanBox() {
  const [code, setCode] = useState('');
  const [result, setResult] = useState<ScanResult | null>(null);
  const action = useAction();
  const scan = () =>
    action.run(async () =>
      setResult(await api<ScanResult>(`/stock/scan?code=${encodeURIComponent(code)}`)),
    );
  return (
    <Card title="Scan">
      <form
        className="scanbox"
        onSubmit={(e) => {
          e.preventDefault();
          void scan();
        }}
      >
        <input
          autoFocus
          placeholder="Scan or type a location, product, lot or serial code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
        <button type="submit" disabled={!code || action.busy}>
          Look up
        </button>
      </form>
      <ErrorText error={action.error} />
      {result?.type === 'location' && (
        <>
          <p>
            Location{' '}
            <strong>
              {result.location.warehouse_code}/{result.location.code}
            </strong>{' '}
            ({result.location.kind})
          </p>
          <BalanceTable rows={result.stock} />
        </>
      )}
      {result?.type === 'product' && (
        <>
          <p>
            <strong>{result.product.sku}</strong> {result.product.name}
          </p>
          <SummaryTable rows={result.stock} />
        </>
      )}
      {result?.type === 'lot' && (
        <>
          <p>
            Lot <strong>{result.lot.lot_no}</strong> of {result.lot.sku}
            {result.lot.expiry_date && `, expires ${date(result.lot.expiry_date)}`}
          </p>
          <BalanceTable rows={result.stock} />
        </>
      )}
      {result?.type === 'serial' && (
        <>
          <p>
            S/N <strong>{result.serial.serial_no}</strong> of {result.serial.sku}:{' '}
            <Status value={result.serial.status} /> {result.serial.location ?? ''}
            {result.serial.sales_order_number && ` · ${result.serial.sales_order_number}`}
            {result.serial.supplier_name && ` · from ${result.serial.supplier_name}`}
          </p>
          <MovesTable moves={result.serial.history} />
        </>
      )}
    </Card>
  );
}

function SummaryTable({ rows, onPick }: { rows: SummaryRow[]; onPick?: (r: SummaryRow) => void }) {
  const costs = rows.some((r) => r.value !== undefined);
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th>Warehouse</th>
            <th className="num">On hand</th>
            <th className="num">Quarantine</th>
            <th className="num">Rejected</th>
            <th className="num">Reserved</th>
            <th className="num">Available</th>
            <th className="num">On order</th>
            {costs && <th className="num">Avg cost</th>}
            {costs && <th className="num">Value (AED)</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={`${r.product_id}-${r.warehouse_id}`}
              className={onPick ? 'click' : ''}
              onClick={() => onPick?.(r)}
            >
              <td>
                <strong>{r.sku}</strong>
                <div className="muted">{r.product_name}</div>
              </td>
              <td>{r.warehouse_code}</td>
              <td className="num">
                {num(r.on_hand)} {r.uom}
              </td>
              <td className="num">{num(r.quarantine)}</td>
              <td className="num">{num(r.rejected)}</td>
              <td className="num">{num(r.reserved)}</td>
              <td className="num">
                <strong>{num(r.available)}</strong>
              </td>
              <td className="num">{num(r.on_order)}</td>
              {costs && <td className="num">{money(r.average_cost)}</td>}
              {costs && <td className="num">{money(r.value)}</td>}
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={10} className="muted">
                No stock.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function BalanceTable({ rows }: { rows: Balance[] }) {
  const costs = rows.some((r) => r.value !== undefined);
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>Location</th>
            <th>Product</th>
            <th>Lot</th>
            <th className="num">Qty</th>
            {costs && <th className="num">Value (AED)</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.product_id}-${r.location_id}-${r.lot_id}`}>
              <td>
                {r.warehouse_code}/{r.location_code}{' '}
                {r.location_kind !== 'storage' && (
                  <span className="muted">({r.location_kind})</span>
                )}
              </td>
              <td>
                <strong>{r.sku}</strong> <span className="muted">{r.product_name}</span>
              </td>
              <td>
                {r.lot_no ?? '–'}
                {r.expiry_date && <div className="muted small">exp. {date(r.expiry_date)}</div>}
              </td>
              <td className="num">
                {num(r.quantity)} {r.uom}
              </td>
              {costs && <td className="num">{money(r.value)}</td>}
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={5} className="muted">
                Nothing here.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

export function StockPage() {
  const [tab, setTab] = useState<'summary' | 'locations' | 'moves' | 'lots' | 'serials'>('summary');
  const [warehouseId, setWarehouseId] = useState('');
  const [search, setSearch] = useState('');
  const [productId, setProductId] = useState('');
  const warehouses = useApi<Warehouse[]>('/warehouses').data ?? [];
  const qs = new URLSearchParams({
    ...(warehouseId && { warehouseId }),
    ...(search && { search }),
    ...(productId && { productId }),
  });
  const summary = useApi<SummaryRow[]>(tab === 'summary' ? `/stock?${qs}` : null);
  const balances = useApi<Balance[]>(tab === 'locations' ? `/stock/balances?${qs}` : null);
  const moves = useApi<Move[]>(tab === 'moves' ? `/stock/moves?${qs}&limit=300` : null);
  const lots = useApi<LotRow[]>(
    tab === 'lots' ? `/stock/lots${productId ? `?productId=${productId}` : ''}` : null,
  );
  const serials = useApi<SerialRow[]>(
    tab === 'serials'
      ? `/stock/serials?${new URLSearchParams({ ...(productId && { productId }), ...(search && { search }) })}`
      : null,
  );
  const total = (summary.data ?? []).reduce((t, r) => t + Number(r.value ?? 0), 0);
  return (
    <section>
      <div className="toolbar">
        <h2>Stock</h2>
        <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
          <option value="">All warehouses</option>
          {warehouses.map((w) => (
            <option key={w.id} value={w.id}>
              {w.code}
            </option>
          ))}
        </select>
        <input
          placeholder="Search SKU or name"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setProductId('');
          }}
        />
        {productId && (
          <button className="link" onClick={() => setProductId('')}>
            Show all products
          </button>
        )}
      </div>
      <ScanBox />
      <div className="tabs">
        {(
          [
            ['summary', 'By product'],
            ['locations', 'By location'],
            ['moves', 'Movements'],
            ['lots', 'Lots'],
            ['serials', 'Serial numbers'],
          ] as const
        ).map(([k, label]) => (
          <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'summary' && (
        <>
          <ErrorText error={summary.error} />
          <SummaryTable
            rows={summary.data ?? []}
            onPick={(r) => {
              setProductId(r.product_id);
              setTab('moves');
            }}
          />
          {summary.data?.some((r) => r.value !== undefined) && (
            <p className="muted small">
              Stock value at weighted average cost: <strong>{money(total, 'AED')}</strong>. Click a
              product to see its movements.
            </p>
          )}
        </>
      )}
      {tab === 'locations' && (
        <>
          <ErrorText error={balances.error} />
          <BalanceTable rows={balances.data ?? []} />
        </>
      )}
      {tab === 'moves' && (
        <>
          <ErrorText error={moves.error} />
          <p className="muted small">
            The stock ledger cannot be edited or deleted. Corrections are made with an adjustment.
          </p>
          <MovesTable moves={moves.data ?? []} />
        </>
      )}
      {tab === 'lots' && (
        <table>
          <thead>
            <tr>
              <th>Lot</th>
              <th>Product</th>
              <th>Supplier lot</th>
              <th>Supplier</th>
              <th>Expiry</th>
              <th className="num">On hand</th>
            </tr>
          </thead>
          <tbody>
            {lots.data?.map((l) => (
              <tr key={l.id}>
                <td>
                  <strong>{l.lot_no}</strong>
                </td>
                <td>{l.sku}</td>
                <td>{l.supplier_lot ?? '–'}</td>
                <td>{l.supplier_name ?? '–'}</td>
                <td>{date(l.expiry_date)}</td>
                <td className="num">{num(l.on_hand)}</td>
              </tr>
            ))}
            {lots.data?.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  No lots.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
      {tab === 'serials' && (
        <table>
          <thead>
            <tr>
              <th>Serial</th>
              <th>Product</th>
              <th>Status</th>
              <th>Location</th>
              <th>Lot</th>
              <th>Sales order</th>
            </tr>
          </thead>
          <tbody>
            {serials.data?.map((s) => (
              <tr key={s.id}>
                <td>
                  <strong>{s.serial_no}</strong>
                </td>
                <td>{s.sku}</td>
                <td>
                  <Status value={s.status} />
                </td>
                <td>{s.location ?? '–'}</td>
                <td>{s.lot_no ?? '–'}</td>
                <td>{s.sales_order_number ?? '–'}</td>
              </tr>
            ))}
            {serials.data?.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  No serial numbers.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Goods receipts and inspection
// ---------------------------------------------------------------------------

interface ReceiptLine {
  id: string;
  line_no: number;
  product_id: string;
  sku: string;
  product_name: string;
  tracking: string;
  quantity: string;
  uom: string;
  location_code: string | null;
  lot_no: string | null;
  inspection_status: string;
  accepted_qty: string;
  rejected_qty: string;
  returned_qty: string;
  inspection_notes: string | null;
  inspected_by_name: string | null;
  inspected_at: string | null;
  unit_cost?: string;
  landed_cost?: string;
  serials: { id: string; serial_no: string; status: string }[];
}
interface Receipt {
  id: string;
  number: string;
  purchase_order_id: string;
  purchase_order_number: string;
  purchase_order_revision: number;
  supplier_id: string;
  supplier_name: string;
  warehouse_id: string;
  warehouse_code: string;
  received_at: string;
  delivery_note: string | null;
  notes: string | null;
  received_by_name: string | null;
  landed_costs?: { kind: string; amount: string }[];
  landed_cost_total?: string;
  lines: ReceiptLine[];
}

export function ReceiptList({ canReceive }: { canReceive: boolean }) {
  const [pending, setPending] = useState(false);
  const { data, error } = useApi<(Receipt & { pending_inspection: number | string })[]>(
    `/goods-receipts${pending ? '?pendingInspection=true' : ''}`,
  );
  const openPos = useApi<
    {
      id: string;
      number: string;
      revision: number;
      supplier_name: string;
      expected_delivery: string | null;
      status: string;
    }[]
  >(canReceive ? '/purchase-orders?receivable=true' : null);
  return (
    <section>
      <div className="toolbar">
        <h2>Goods receipts</h2>
        <label className="check">
          <input type="checkbox" checked={pending} onChange={(e) => setPending(e.target.checked)} />
          Waiting for inspection only
        </label>
      </div>
      {canReceive && openPos.data && openPos.data.length > 0 && (
        <Card title="Expected deliveries">
          <table>
            <tbody>
              {openPos.data.map((o) => (
                <tr key={o.id}>
                  <td>
                    <strong>
                      {o.number}
                      {o.revision > 0 && ` Rev ${o.revision}`}
                    </strong>
                  </td>
                  <td>{o.supplier_name}</td>
                  <td>{date(o.expected_delivery)}</td>
                  <td>
                    <Status value={o.status} />
                  </td>
                  <td className="actions">
                    <button className="primary" onClick={() => go(`/goods-receipts/new/${o.id}`)}>
                      Receive
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <ErrorText error={error} />
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>PO</th>
            <th>Supplier</th>
            <th>Received</th>
            <th>Delivery note</th>
            <th>Inspection</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((g) => (
            <tr key={g.id} className="click" onClick={() => go(`/goods-receipts/${g.id}`)}>
              <td>
                <strong>{g.number}</strong>
              </td>
              <td>{g.purchase_order_number}</td>
              <td>{g.supplier_name}</td>
              <td>{date(g.received_at)}</td>
              <td>{g.delivery_note ?? '–'}</td>
              <td>
                {Number(g.pending_inspection) > 0 ? (
                  <Status value="pending" />
                ) : (
                  <span className="muted">–</span>
                )}
              </td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={6} className="muted">
                No receipts.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

interface PoForReceipt {
  id: string;
  number: string;
  revision: number;
  status: string;
  supplier_name: string;
  currency: string;
  warehouse_id: string | null;
  lines: {
    id: string;
    line_no: number;
    sku: string | null;
    description: string;
    quantity: string;
    received_qty: string;
    uom: string;
    tracking: string | null;
    requires_inspection: boolean | null;
  }[];
}

export function NewReceipt({ poId }: { poId: string }) {
  const { data: po, error } = useApi<PoForReceipt>(`/purchase-orders/${poId}`);
  const warehouses = useWarehouses();
  const [deliveryNote, setDeliveryNote] = useState('');
  const [notes, setNotes] = useState('');
  const [landed, setLanded] = useState<{ kind: string; amount: string }[]>([]);
  const [lines, setLines] = useState<
    Record<
      string,
      {
        qty: string;
        locationId: string;
        lotNo: string;
        supplierLot: string;
        expiry: string;
        serials: string;
      }
    >
  >({});
  const action = useAction();
  useEffect(() => {
    if (!po) return;
    setLines(
      Object.fromEntries(
        po.lines.map((l) => [
          l.id,
          {
            qty: String(Math.max(0, Number(l.quantity) - Number(l.received_qty))),
            locationId: '',
            lotNo: '',
            supplierLot: '',
            expiry: '',
            serials: '',
          },
        ]),
      ),
    );
  }, [po]);
  if (!po) return <ErrorText error={error} />;
  const wh = warehouses.find((w) => w.id === po.warehouse_id) ?? warehouses[0];
  const locations = (wh?.locations ?? []).filter(
    (l) => l.is_active && ['receiving', 'storage', 'quarantine'].includes(l.kind),
  );
  const set = (id: string, patch: object) =>
    setLines({ ...lines, [id]: { ...lines[id], ...patch } });
  const submit = () =>
    action.run(async () => {
      const body = {
        purchaseOrderId: po.id,
        deliveryNote: deliveryNote || null,
        notes: notes || null,
        landedCosts: landed.filter((c) => c.amount),
        lines: po.lines
          .filter((l) => Number(lines[l.id]?.qty) > 0)
          .map((l) => {
            const v = lines[l.id];
            return {
              purchaseOrderLineId: l.id,
              quantity: v.qty,
              locationId: v.locationId || null,
              ...(l.tracking === 'lot' && {
                lotNo: v.lotNo || null,
                supplierLot: v.supplierLot || null,
                expiryDate: v.expiry || null,
              }),
              ...(l.tracking === 'serial' && {
                serialNos: v.serials.split(/[\s,]+/).filter(Boolean),
              }),
            };
          }),
      };
      const g = await post<{ id: string }>('/goods-receipts', body);
      go(`/goods-receipts/${g.id}`);
    });
  return (
    <section className="page">
      <div className="toolbar">
        <Link to={`/purchase-orders/${po.id}`}>← {po.number}</Link>
      </div>
      <h2>
        Receive {po.number}
        {po.revision > 0 && ` Rev ${po.revision}`} <span className="muted">{po.supplier_name}</span>
      </h2>
      <Card>
        <div className="grid">
          <Field label="Supplier delivery note">
            <input value={deliveryNote} onChange={(e) => setDeliveryNote(e.target.value)} />
          </Field>
          <Field label="Notes" wide>
            <input value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>
      </Card>
      <Card title="What arrived">
        <p className="muted small">
          Items that need inspection go to quarantine (QC) automatically. Leave the location blank
          to use the receiving dock. Quantities above the open PO quantity are refused.
        </p>
        <div className="scroll">
          <table className="lines">
            <thead>
              <tr>
                <th>Line</th>
                <th className="num">Open</th>
                <th className="num">Received now</th>
                <th>Put to</th>
                <th>Lot / serial numbers</th>
              </tr>
            </thead>
            <tbody>
              {po.lines.map((l) => {
                const v = lines[l.id];
                const open = Number(l.quantity) - Number(l.received_qty);
                if (!v) return null;
                return (
                  <tr key={l.id}>
                    <td>
                      <strong>{l.sku ?? ''}</strong> {l.description}
                      {l.requires_inspection && <div className="muted small">needs inspection</div>}
                    </td>
                    <td className="num">
                      {num(open)} {l.uom}
                    </td>
                    <td>
                      <input
                        className="num"
                        value={v.qty}
                        onChange={(e) => set(l.id, { qty: e.target.value })}
                      />
                    </td>
                    <td>
                      {l.requires_inspection ? (
                        <span className="muted">QC</span>
                      ) : (
                        <select
                          value={v.locationId}
                          onChange={(e) => set(l.id, { locationId: e.target.value })}
                        >
                          <option value="">Receiving dock</option>
                          {locations
                            .filter((x) => x.kind !== 'quarantine')
                            .map((x) => (
                              <option key={x.id} value={x.id}>
                                {x.code}
                              </option>
                            ))}
                        </select>
                      )}
                    </td>
                    <td>
                      {l.tracking === 'lot' && (
                        <div className="form inline">
                          <input
                            placeholder="Lot no. (blank = automatic)"
                            value={v.lotNo}
                            onChange={(e) => set(l.id, { lotNo: e.target.value })}
                          />
                          <input
                            placeholder="Supplier lot"
                            value={v.supplierLot}
                            onChange={(e) => set(l.id, { supplierLot: e.target.value })}
                          />
                          <input
                            type="date"
                            title="Expiry"
                            value={v.expiry}
                            onChange={(e) => set(l.id, { expiry: e.target.value })}
                          />
                        </div>
                      )}
                      {l.tracking === 'serial' && (
                        <textarea
                          rows={2}
                          placeholder="One serial number per line (scan them)"
                          value={v.serials}
                          onChange={(e) => set(l.id, { serials: e.target.value })}
                        />
                      )}
                      {(!l.tracking || l.tracking === 'none') && <span className="muted">–</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title="Landed costs (AED)">
        <p className="muted small">
          Freight, duty and clearance paid for this delivery are added to the stock cost, shared by
          line value.
        </p>
        {landed.map((c, i) => (
          <div key={i} className="form inline">
            <select
              value={c.kind}
              onChange={(e) =>
                setLanded(landed.map((x, j) => (j === i ? { ...x, kind: e.target.value } : x)))
              }
            >
              {['freight', 'duty', 'clearance', 'insurance', 'other'].map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
            <input
              placeholder="Amount"
              value={c.amount}
              onChange={(e) =>
                setLanded(landed.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))
              }
            />
            <button className="link" onClick={() => setLanded(landed.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
        ))}
        <button onClick={() => setLanded([...landed, { kind: 'freight', amount: '' }])}>
          Add cost
        </button>
      </Card>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button className="primary" disabled={action.busy} onClick={submit}>
          Post receipt
        </button>
      </div>
    </section>
  );
}

export function ReceiptPage({
  id,
  canInspect,
  canReturn,
}: {
  id: string;
  canInspect: boolean;
  canReturn: boolean;
}) {
  const { data: g, error, setData } = useApi<Receipt>(`/goods-receipts/${id}`);
  const [inspecting, setInspecting] = useState<ReceiptLine | null>(null);
  const [returning, setReturning] = useState<ReceiptLine | null>(null);
  const [f, setF] = useState({ accepted: '', rejected: '', serials: '', notes: '' });
  const action = useAction();
  if (!g) return <ErrorText error={error} />;
  const costs = g.lines.some((l) => l.unit_cost !== undefined);
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/goods-receipts">← Receipts</Link>
      </div>
      <div className="toolbar">
        <h2>{g.number}</h2>
        <span className="grow" />
        {can('inventory.movements.manage') && (
          <button
            disabled={action.busy}
            onClick={() =>
              action.run(async () =>
                setData(await post<Receipt>(`/goods-receipts/${id}/put-away`, {})),
              )
            }
          >
            Put away to storage
          </button>
        )}
      </div>
      <Card>
        <dl className="facts">
          <dt>Purchase order</dt>
          <dd>
            <Link to={`/purchase-orders/${g.purchase_order_id}`}>
              {g.purchase_order_number}
              {g.purchase_order_revision > 0 && ` Rev ${g.purchase_order_revision}`}
            </Link>
          </dd>
          <dt>Supplier</dt>
          <dd>{g.supplier_name}</dd>
          <dt>Received</dt>
          <dd>
            {new Date(g.received_at).toLocaleString('en-GB')} by {g.received_by_name ?? '–'}
          </dd>
          <dt>Delivery note</dt>
          <dd>{g.delivery_note ?? '–'}</dd>
          {g.landed_cost_total !== undefined && (
            <>
              <dt>Landed costs</dt>
              <dd>
                {money(g.landed_cost_total, 'AED')}{' '}
                <span className="muted">
                  {g.landed_costs?.map((c) => `${c.kind} ${num(c.amount)}`).join(', ')}
                </span>
              </dd>
            </>
          )}
        </dl>
        {g.notes && <p className="pre">{g.notes}</p>}
      </Card>
      <ErrorText error={action.error} />
      <Card title="Lines">
        <div className="scroll">
          <table className="lines">
            <thead>
              <tr>
                <th>Item</th>
                <th className="num">Received</th>
                <th>Location</th>
                <th>Inspection</th>
                <th className="num">Accepted</th>
                <th className="num">Rejected</th>
                <th className="num">Returned</th>
                {costs && <th className="num">Unit cost (AED)</th>}
                <th />
              </tr>
            </thead>
            <tbody>
              {g.lines.map((l) => (
                <tr key={l.id}>
                  <td>
                    <strong>{l.sku}</strong> {l.product_name}
                    {l.lot_no && <div className="muted small">lot {l.lot_no}</div>}
                    {l.serials.length > 0 && (
                      <div className="muted small">
                        S/N {l.serials.map((s) => s.serial_no).join(', ')}
                      </div>
                    )}
                    {l.inspection_notes && (
                      <div className="muted small">“{l.inspection_notes}”</div>
                    )}
                  </td>
                  <td className="num">
                    {num(l.quantity)} {l.uom}
                  </td>
                  <td>{l.location_code ?? '–'}</td>
                  <td>
                    <Status value={l.inspection_status} />
                    {l.inspected_by_name && (
                      <div className="muted small">
                        {l.inspected_by_name}, {date(l.inspected_at)}
                      </div>
                    )}
                  </td>
                  <td className="num">{num(l.accepted_qty)}</td>
                  <td className="num">{num(l.rejected_qty)}</td>
                  <td className="num">{num(l.returned_qty)}</td>
                  {costs && (
                    <td className="num">
                      {num(l.unit_cost)}
                      {Number(l.landed_cost) > 0 && (
                        <div className="muted small">incl. landed {money(l.landed_cost)}</div>
                      )}
                    </td>
                  )}
                  <td className="actions">
                    {canInspect && l.inspection_status === 'pending' && (
                      <button
                        className="primary"
                        onClick={() => {
                          setReturning(null);
                          setInspecting(l);
                          setF({
                            accepted: plain(l.quantity),
                            rejected: '0',
                            serials: '',
                            notes: '',
                          });
                        }}
                      >
                        Inspect
                      </button>
                    )}
                    {canReturn && l.inspection_status !== 'pending' && (
                      <button
                        onClick={() => {
                          setInspecting(null);
                          setReturning(l);
                          setF({
                            accepted: '',
                            rejected: plain(
                              String(Number(l.rejected_qty) - Number(l.returned_qty) || 0),
                            ),
                            serials: '',
                            notes: '',
                          });
                        }}
                      >
                        Return to supplier
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {inspecting && (
        <Card title={`Inspect ${inspecting.sku}`}>
          <div className="grid">
            <Field label="Accepted (to stock)">
              <input
                value={f.accepted}
                onChange={(e) => setF({ ...f, accepted: e.target.value })}
              />
            </Field>
            <Field label="Rejected (to REJ)">
              <input
                value={f.rejected}
                onChange={(e) => setF({ ...f, rejected: e.target.value })}
              />
            </Field>
            {inspecting.tracking === 'serial' && (
              <Field label="Rejected serial numbers" wide>
                <textarea
                  rows={2}
                  value={f.serials}
                  onChange={(e) => setF({ ...f, serials: e.target.value })}
                />
              </Field>
            )}
            <Field label="Inspection notes" wide>
              <textarea
                rows={2}
                value={f.notes}
                onChange={(e) => setF({ ...f, notes: e.target.value })}
              />
            </Field>
          </div>
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  setData(
                    await post<Receipt>(`/goods-receipts/${id}/lines/${inspecting.id}/inspect`, {
                      acceptedQty: f.accepted || '0',
                      rejectedQty: f.rejected || '0',
                      rejectedSerialNos: f.serials.split(/[\s,]+/).filter(Boolean),
                      notes: f.notes || null,
                    }),
                  );
                  setInspecting(null);
                })
              }
            >
              Record inspection
            </button>
            <button onClick={() => setInspecting(null)}>Cancel</button>
          </div>
        </Card>
      )}
      {returning && (
        <Card title={`Return ${returning.sku} to ${g.supplier_name}`}>
          <p className="muted small">
            Rejected stock is returned first. The PO line becomes open again for a replacement.
          </p>
          <div className="grid">
            <Field label="Quantity">
              <input
                value={f.rejected}
                onChange={(e) => setF({ ...f, rejected: e.target.value })}
              />
            </Field>
            {returning.tracking === 'serial' && (
              <Field label="Serial numbers" wide>
                <textarea
                  rows={2}
                  value={f.serials}
                  onChange={(e) => setF({ ...f, serials: e.target.value })}
                />
              </Field>
            )}
            <Field label="Reason" wide>
              <input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
            </Field>
          </div>
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  setData(
                    await post<Receipt>(`/goods-receipts/${id}/lines/${returning.id}/return`, {
                      quantity: f.rejected,
                      serialNos: f.serials.split(/[\s,]+/).filter(Boolean),
                      reason: f.notes || null,
                    }),
                  );
                  setReturning(null);
                })
              }
            >
              Post return
            </button>
            <button onClick={() => setReturning(null)}>Cancel</button>
          </div>
        </Card>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Transfers, issues and reservations
// ---------------------------------------------------------------------------

interface PickLine {
  key: string;
  balance: Balance;
  quantity: string;
  toLocationId: string;
  serialIds: string[];
  salesOrderLineId: string;
}
const balanceKey = (b: Balance) => `${b.product_id}|${b.location_id}|${b.lot_id ?? ''}`;

/** Lines picked from what is on the shelves (product + location + lot). */
function PickLines({
  warehouseId,
  lines,
  setLines,
  kinds,
  extra,
}: {
  warehouseId: string;
  lines: PickLine[];
  setLines: (l: PickLine[]) => void;
  kinds: string[];
  extra: (l: PickLine, set: (p: Partial<PickLine>) => void) => ReactNode;
}) {
  const balances =
    useApi<Balance[]>(warehouseId ? `/stock/balances?warehouseId=${warehouseId}` : null).data ?? [];
  const serials = useApi<SerialRow[]>('/stock/serials?status=in_stock').data ?? [];
  const [pick, setPick] = useState('');
  const usable = balances.filter((b) => kinds.includes(b.location_kind));
  return (
    <>
      <div className="scroll">
        <table className="lines">
          <thead>
            <tr>
              <th>From</th>
              <th>Item</th>
              <th className="num">On shelf</th>
              <th className="num">Quantity</th>
              <th />
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => {
              const set = (p: Partial<PickLine>) =>
                setLines(lines.map((x, j) => (j === i ? { ...x, ...p } : x)));
              const b = l.balance;
              const here = serials.filter(
                (s) => s.product_id === b.product_id && s.location_id === b.location_id,
              );
              return (
                <tr key={l.key}>
                  <td>{b.location_code}</td>
                  <td>
                    <strong>{b.sku}</strong>{' '}
                    {b.lot_no && <span className="muted">lot {b.lot_no}</span>}
                  </td>
                  <td className="num">{num(b.quantity)}</td>
                  <td>
                    {b.tracking === 'serial' ? (
                      <select
                        multiple
                        value={l.serialIds}
                        onChange={(e) => {
                          const ids = [...e.target.selectedOptions].map((o) => o.value);
                          set({ serialIds: ids, quantity: String(ids.length) });
                        }}
                      >
                        {here.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.serial_no}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        className="num"
                        value={l.quantity}
                        onChange={(e) => set({ quantity: e.target.value })}
                      />
                    )}
                  </td>
                  <td>{extra(l, set)}</td>
                  <td>
                    <button
                      className="link"
                      onClick={() => setLines(lines.filter((_, j) => j !== i))}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="form inline">
        <select value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">Add from shelf…</option>
          {usable.map((b) => (
            <option key={balanceKey(b)} value={balanceKey(b)}>
              {b.location_code} · {b.sku}
              {b.lot_no ? ` · lot ${b.lot_no}` : ''} · {num(b.quantity)} {b.uom}
            </option>
          ))}
        </select>
        <button
          disabled={!pick}
          onClick={() => {
            const b = usable.find((x) => balanceKey(x) === pick)!;
            setLines([
              ...lines,
              {
                key: `${pick}-${Date.now()}`,
                balance: b,
                quantity: plain(b.quantity),
                toLocationId: '',
                serialIds: [],
                salesOrderLineId: '',
              },
            ]);
            setPick('');
          }}
        >
          Add
        </button>
      </div>
    </>
  );
}

const pickBody = (l: PickLine) => ({
  productId: l.balance.product_id,
  quantity: l.quantity,
  lotId: l.balance.lot_id,
  ...(l.balance.tracking === 'serial' && { serialIds: l.serialIds }),
});

interface SalesOrderLite {
  id: string;
  number: string;
  customer_name: string;
  status: string;
}
interface SalesOrderLines {
  id: string;
  number: string;
  project_reference: string | null;
  lines: {
    id: string;
    line_no: number;
    model: string | null;
    description: string;
    quantity: string;
    delivered_qty?: string;
  }[];
}

export function MovementsPage({ canMove }: { canMove: boolean }) {
  const [tab, setTab] = useState<'transfer' | 'issue' | 'reserve' | 'history'>(
    canMove ? 'transfer' : 'history',
  );
  const warehouses = useWarehouses();
  const [warehouseId, setWarehouseId] = useState('');
  useEffect(() => {
    if (!warehouseId && warehouses[0]) setWarehouseId(warehouses[0].id);
  }, [warehouses, warehouseId]);
  return (
    <section>
      <div className="toolbar">
        <h2>Stock movements</h2>
        <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
          {warehouses.map((w) => (
            <option key={w.id} value={w.id}>
              {w.code} · {w.name}
            </option>
          ))}
        </select>
      </div>
      <div className="tabs">
        {(
          [
            ['transfer', 'Put away / transfer', canMove],
            ['issue', 'Issue to project / order', canMove],
            ['reserve', 'Reservations', true],
            ['history', 'Recent documents', true],
          ] as const
        )
          .filter(([, , show]) => show)
          .map(([k, label]) => (
            <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
              {label}
            </button>
          ))}
      </div>
      {tab === 'transfer' && warehouseId && (
        <TransferForm
          key={warehouseId}
          warehouse={warehouses.find((w) => w.id === warehouseId)!}
          allWarehouses={warehouses}
        />
      )}
      {tab === 'issue' && warehouseId && <IssueForm key={warehouseId} warehouseId={warehouseId} />}
      {tab === 'reserve' && <Reservations canMove={canMove} warehouseId={warehouseId} />}
      {tab === 'history' && <History />}
    </section>
  );
}

function TransferForm({
  warehouse,
  allWarehouses,
}: {
  warehouse: Warehouse;
  allWarehouses: Warehouse[];
}) {
  const [lines, setLines] = useState<PickLine[]>([]);
  const [notes, setNotes] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const action = useAction();
  const targets = allWarehouses.flatMap((w) =>
    (w.locations ?? [])
      .filter((l) => l.is_active && ['storage', 'shipping', 'receiving'].includes(l.kind))
      .map((l) => ({ ...l, label: w.id === warehouse.id ? l.code : `${w.code}/${l.code}` })),
  );
  return (
    <Card title="Move stock between locations">
      <p className="muted small">
        Put away from the receiving dock to a bin, or move between bins and warehouses. Quarantine
        and rejected stock is moved by inspection, not here.
      </p>
      <PickLines
        warehouseId={warehouse.id}
        lines={lines}
        setLines={setLines}
        kinds={['receiving', 'storage', 'shipping']}
        extra={(l, set) => (
          <select value={l.toLocationId} onChange={(e) => set({ toLocationId: e.target.value })}>
            <option value="">To…</option>
            {targets
              .filter((t) => t.id !== l.balance.location_id)
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
          </select>
        )}
      />
      <Field label="Notes" wide>
        <input value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <ErrorText error={action.error} />
      {done && <p>Posted {done}.</p>}
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !lines.length || lines.some((l) => !l.toLocationId)}
          onClick={() =>
            action.run(async () => {
              const t = await post<{ number: string }>('/stock-transfers', {
                notes: notes || null,
                lines: lines.map((l) => ({
                  ...pickBody(l),
                  fromLocationId: l.balance.location_id,
                  toLocationId: l.toLocationId,
                })),
              });
              setDone(t.number);
              setLines([]);
            })
          }
        >
          Post transfer
        </button>
      </div>
    </Card>
  );
}

function IssueForm({ warehouseId }: { warehouseId: string }) {
  const orders =
    useApi<SalesOrderLite[]>('/sales-orders').data?.filter((o) =>
      ['confirmed', 'in_progress'].includes(o.status),
    ) ?? [];
  const [soId, setSoId] = useState('');
  const so = useApi<SalesOrderLines>(soId ? `/sales-orders/${soId}` : null).data;
  const [f, setF] = useState({
    projectReference: '',
    issuedTo: '',
    deliveryAddress: '',
    notes: '',
  });
  const [lines, setLines] = useState<PickLine[]>([]);
  const [done, setDone] = useState<string | null>(null);
  const [doneId, setDoneId] = useState<string | null>(null);
  const action = useAction();
  return (
    <Card title="Issue stock">
      <p className="muted small">
        Issue material to a sales order or a project. Stock reserved for other orders cannot be
        issued.
      </p>
      <div className="grid">
        <Field label="Sales order">
          <select value={soId} onChange={(e) => setSoId(e.target.value)}>
            <option value="">None (internal use)</option>
            {orders.map((o) => (
              <option key={o.id} value={o.id}>
                {o.number} · {o.customer_name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Project reference">
          <input
            placeholder={so?.project_reference ?? ''}
            value={f.projectReference}
            onChange={(e) => setF({ ...f, projectReference: e.target.value })}
          />
        </Field>
        <Field label="Issued to">
          <input value={f.issuedTo} onChange={(e) => setF({ ...f, issuedTo: e.target.value })} />
        </Field>
        {soId && (
          <Field label="Delivery address (printed on the delivery note)" wide>
            <input
              value={f.deliveryAddress}
              onChange={(e) => setF({ ...f, deliveryAddress: e.target.value })}
            />
          </Field>
        )}
        <Field label="Notes" wide>
          <input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
        </Field>
      </div>
      <PickLines
        warehouseId={warehouseId}
        lines={lines}
        setLines={setLines}
        kinds={['storage', 'shipping', 'receiving']}
        extra={(l, set) =>
          so ? (
            <select
              value={l.salesOrderLineId}
              onChange={(e) => set({ salesOrderLineId: e.target.value })}
            >
              <option value="">Order line…</option>
              {so.lines.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.line_no} · {x.model ?? x.description.slice(0, 30)} ({num(x.quantity)})
                </option>
              ))}
            </select>
          ) : null
        }
      />
      <ErrorText error={action.error} />
      {done && (
        <p>
          Posted {done}.{' '}
          {doneId && (
            <button
              className="link"
              onClick={() => void openPdf(`/goods-issues/${doneId}/delivery-note`)}
            >
              Print the delivery note
            </button>
          )}
        </p>
      )}
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !lines.length}
          onClick={() =>
            action.run(async () => {
              const g = await post<{ id: string; number: string }>('/goods-issues', {
                salesOrderId: soId || null,
                projectReference: f.projectReference || null,
                issuedTo: f.issuedTo || null,
                deliveryAddress: (soId && f.deliveryAddress) || null,
                notes: f.notes || null,
                lines: lines.map((l) => ({
                  ...pickBody(l),
                  locationId: l.balance.location_id,
                  salesOrderLineId: l.salesOrderLineId || null,
                })),
              });
              setDone(g.number);
              setDoneId(soId ? g.id : null);
              setLines([]);
            })
          }
        >
          Post issue
        </button>
      </div>
    </Card>
  );
}

function Reservations({ canMove, warehouseId }: { canMove: boolean; warehouseId: string }) {
  const { data, error, reload } = useApi<
    {
      id: string;
      sku: string;
      product_name: string;
      warehouse_code: string;
      sales_order_id: string | null;
      sales_order_number: string | null;
      quantity: string;
      issued_qty: string;
      notes: string | null;
      created_at: string;
    }[]
  >('/stock-reservations');
  const orders =
    useApi<SalesOrderLite[]>(canMove ? '/sales-orders' : null).data?.filter((o) =>
      ['confirmed', 'in_progress'].includes(o.status),
    ) ?? [];
  const [soId, setSoId] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const action = useAction();
  return (
    <Card title="Stock reserved for orders">
      {canMove && (
        <div className="form inline">
          <select value={soId} onChange={(e) => setSoId(e.target.value)}>
            <option value="">Reserve available stock for sales order…</option>
            {orders.map((o) => (
              <option key={o.id} value={o.id}>
                {o.number} · {o.customer_name}
              </option>
            ))}
          </select>
          <button
            disabled={!soId || action.busy}
            onClick={() =>
              action.run(async () => {
                const r = await post<{ sku: string; reserved: string; short: string }[]>(
                  `/sales-orders/${soId}/reserve`,
                  { warehouseId },
                );
                const short = r.filter((x) => Number(x.short) > 0);
                setMessage(
                  !r.length
                    ? 'Nothing left to reserve for this order.'
                    : short.length
                      ? `Reserved what is available. Short: ${short.map((s) => `${s.sku} ${num(s.short)}`).join(', ')}. Raise a requisition for the rest.`
                      : 'All open lines are reserved.',
                );
                await reload();
              })
            }
          >
            Reserve
          </button>
        </div>
      )}
      {message && <p className="muted">{message}</p>}
      <ErrorText error={error ?? action.error} />
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th>Warehouse</th>
            <th>For</th>
            <th className="num">Reserved</th>
            <th className="num">Issued</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {data?.map((r) => (
            <tr key={r.id}>
              <td>
                <strong>{r.sku}</strong> <span className="muted">{r.product_name}</span>
              </td>
              <td>{r.warehouse_code}</td>
              <td>
                {r.sales_order_id ? (
                  <Link to={`/sales-orders/${r.sales_order_id}`}>{r.sales_order_number}</Link>
                ) : (
                  (r.notes ?? '–')
                )}
              </td>
              <td className="num">{num(r.quantity)}</td>
              <td className="num">{num(r.issued_qty)}</td>
              <td>
                {canMove && (
                  <button
                    className="link"
                    onClick={() =>
                      action.run(
                        async () => (await post(`/stock-reservations/${r.id}/release`), reload()),
                      )
                    }
                  >
                    Release
                  </button>
                )}
              </td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={6} className="muted">
                Nothing reserved.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </Card>
  );
}

function History() {
  const transfers = useApi<
    {
      id: string;
      number: string;
      posted_at: string;
      posted_by_name: string | null;
      notes: string | null;
    }[]
  >('/stock-transfers').data;
  const { data: issues, reload: reloadIssues } = useApi<GoodsIssueRow[]>('/goods-issues');
  const [source, setSource] = useState<{ type: string; id: string; number: string } | null>(null);
  const moves = useApi<Move[]>(
    source ? `/stock/moves?sourceType=${source.type}&sourceId=${source.id}` : null,
  ).data;
  return (
    <>
      <Card title="Issues">
        <table>
          <tbody>
            {issues?.map((g) => (
              <tr
                key={g.id}
                className="click"
                onClick={() => setSource({ type: 'goods_issue', id: g.id, number: g.number })}
              >
                <td>
                  <strong>{g.number}</strong>
                </td>
                <td>{new Date(g.posted_at).toLocaleString('en-GB')}</td>
                <td>
                  {[g.sales_order_number, g.project_reference, g.issued_to]
                    .filter(Boolean)
                    .join(' · ') || '–'}
                </td>
                <td>{g.posted_by_name}</td>
                <td>{g.sales_order_id && <DeliveryStatus issue={g} />}</td>
                <td>
                  <DeliveryActions issue={g} onChange={() => void reloadIssues()} />
                </td>
              </tr>
            ))}
            {issues?.length === 0 && (
              <tr>
                <td className="muted">No issues yet.</td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
      <Card title="Transfers">
        <table>
          <tbody>
            {transfers?.map((t) => (
              <tr
                key={t.id}
                className="click"
                onClick={() => setSource({ type: 'stock_transfer', id: t.id, number: t.number })}
              >
                <td>
                  <strong>{t.number}</strong>
                </td>
                <td>{new Date(t.posted_at).toLocaleString('en-GB')}</td>
                <td>{t.notes ?? '–'}</td>
                <td>{t.posted_by_name}</td>
              </tr>
            ))}
            {transfers?.length === 0 && (
              <tr>
                <td className="muted">No transfers yet.</td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
      {source && moves && (
        <Card title={`Lines of ${source.number}`}>
          <MovesTable moves={moves} />
        </Card>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Adjustments and counts
// ---------------------------------------------------------------------------

interface Adjustment {
  id: string;
  number: string;
  status: string;
  warehouse_id: string;
  warehouse_code: string;
  reason: string;
  count_session_id: string | null;
  count_number?: string | null;
  value_change: string;
  approval_amount: string;
  created_by_name?: string | null;
  created_at: string;
  posted_at: string | null;
  lines: {
    id: string;
    line_no: number;
    product_id: string;
    sku: string;
    product_name: string;
    uom: string;
    location_id: string;
    location_code: string;
    lot_no: string | null;
    serial_no: string | null;
    quantity_change: string;
    unit_cost: string | null;
    notes: string | null;
  }[];
  approval: ApprovalSummary | null;
}

export function AdjustmentList({ canManage }: { canManage: boolean }) {
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState(false);
  const { data, error } = useApi<Adjustment[]>(
    `/stock-adjustments${status ? `?status=${status}` : ''}`,
  );
  return (
    <section>
      <div className="toolbar">
        <h2>Stock adjustments and write-offs</h2>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All</option>
          {['draft', 'pending_approval', 'approved', 'posted', 'rejected', 'cancelled'].map((s) => (
            <option key={s} value={s}>
              {s.replace('_', ' ')}
            </option>
          ))}
        </select>
        <span className="grow" />
        {canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            New adjustment
          </button>
        )}
      </div>
      <p className="muted small">
        Adjustments are valued at the weighted average cost and approved by value before they post.
      </p>
      {adding && <AdjustmentForm onCancel={() => setAdding(false)} />}
      <ErrorText error={error} />
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>Warehouse</th>
            <th>Reason</th>
            <th>Created</th>
            <th>Status</th>
            <th className="num">Value change (AED)</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((a) => (
            <tr key={a.id} className="click" onClick={() => go(`/stock-adjustments/${a.id}`)}>
              <td>
                <strong>{a.number}</strong>
              </td>
              <td>{a.warehouse_code}</td>
              <td>{a.reason}</td>
              <td>
                {date(a.created_at)}{' '}
                {a.created_by_name && <span className="muted">{a.created_by_name}</span>}
              </td>
              <td>
                <Status value={a.status} />
              </td>
              <td className="num">{money(a.value_change)}</td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={6} className="muted">
                No adjustments.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

interface AdjEdit {
  productId: string;
  locationId: string;
  lotNo: string;
  serialNo: string;
  quantityChange: string;
  unitCost: string;
  notes: string;
}

function AdjustmentLines({
  lines,
  setLines,
  locations,
}: {
  lines: AdjEdit[];
  setLines: (l: AdjEdit[]) => void;
  locations: Location[];
}) {
  const products = useProducts();
  const set = (i: number, p: Partial<AdjEdit>) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, ...p } : l)));
  return (
    <>
      <div className="scroll">
        <table className="lines">
          <thead>
            <tr>
              <th>Product</th>
              <th>Location</th>
              <th>Lot / serial</th>
              <th className="num">Change (+/−)</th>
              <th className="num">Unit cost (gains)</th>
              <th>Note</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => {
              const p = products.find((x) => x.id === l.productId);
              return (
                <tr key={i}>
                  <td>
                    <select
                      value={l.productId}
                      onChange={(e) => set(i, { productId: e.target.value })}
                    >
                      <option value="">–</option>
                      {products.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.sku}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <select
                      value={l.locationId}
                      onChange={(e) => set(i, { locationId: e.target.value })}
                    >
                      <option value="">–</option>
                      {locations.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.code}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    {p?.tracking === 'lot' && (
                      <input
                        placeholder="Lot no."
                        value={l.lotNo}
                        onChange={(e) => set(i, { lotNo: e.target.value })}
                      />
                    )}
                    {p?.tracking === 'serial' && (
                      <input
                        placeholder="Serial no."
                        value={l.serialNo}
                        onChange={(e) => set(i, { serialNo: e.target.value })}
                      />
                    )}
                  </td>
                  <td>
                    <input
                      className="num"
                      value={l.quantityChange}
                      onChange={(e) => set(i, { quantityChange: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="num"
                      placeholder="average"
                      value={l.unitCost}
                      onChange={(e) => set(i, { unitCost: e.target.value })}
                    />
                  </td>
                  <td>
                    <input value={l.notes} onChange={(e) => set(i, { notes: e.target.value })} />
                  </td>
                  <td>
                    <button
                      className="link"
                      onClick={() => setLines(lines.filter((_, j) => j !== i))}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <button
        onClick={() =>
          setLines([
            ...lines,
            {
              productId: '',
              locationId: '',
              lotNo: '',
              serialNo: '',
              quantityChange: '',
              unitCost: '',
              notes: '',
            },
          ])
        }
      >
        Add line
      </button>
    </>
  );
}

const adjBody = (lines: AdjEdit[]) =>
  lines.map((l) => ({
    productId: l.productId,
    locationId: l.locationId,
    lotNo: l.lotNo || null,
    serialNo: l.serialNo || null,
    quantityChange: l.quantityChange,
    unitCost: l.unitCost || null,
    notes: l.notes || null,
  }));

function AdjustmentForm({ onCancel }: { onCancel: () => void }) {
  const warehouses = useWarehouses();
  const [warehouseId, setWarehouseId] = useState('');
  const [reason, setReason] = useState('');
  const [lines, setLines] = useState<AdjEdit[]>([]);
  const action = useAction();
  const wh = warehouses.find((w) => w.id === warehouseId) ?? warehouses[0];
  return (
    <Card title="New adjustment">
      <div className="grid">
        <Field label="Warehouse">
          <select value={wh?.id ?? ''} onChange={(e) => setWarehouseId(e.target.value)}>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Reason (e.g. damaged in handling, found in count)" wide>
          <input value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
      <AdjustmentLines
        lines={lines}
        setLines={setLines}
        locations={(wh?.locations ?? []).filter((l) => l.is_active)}
      />
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !wh || reason.length < 3 || !lines.length}
          onClick={() =>
            action.run(async () => {
              const a = await post<{ id: string }>('/stock-adjustments', {
                warehouseId: wh!.id,
                reason,
                lines: adjBody(lines),
              });
              go(`/stock-adjustments/${a.id}`);
            })
          }
        >
          Save draft
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </Card>
  );
}

export function AdjustmentPage({ id, canManage }: { id: string; canManage: boolean }) {
  const { data: a, error, setData } = useApi<Adjustment>(`/stock-adjustments/${id}`);
  const warehouses = useWarehouses();
  const [editing, setEditing] = useState<AdjEdit[] | null>(null);
  const action = useAction();
  if (!a) return <ErrorText error={error} />;
  const act = (path: string) =>
    action.run(async () => setData(await post<Adjustment>(`/stock-adjustments/${id}/${path}`)));
  const locations = (warehouses.find((w) => w.id === a.warehouse_id)?.locations ?? []).filter(
    (l) => l.is_active,
  );
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/stock-adjustments">← Adjustments</Link>
      </div>
      <div className="toolbar">
        <h2>{a.number}</h2>
        <Status value={a.status} />
        <span className="grow" />
        {canManage && ['draft', 'rejected'].includes(a.status) && !editing && (
          <>
            <button
              onClick={() =>
                setEditing(
                  a.lines.map((l) => ({
                    productId: l.product_id,
                    locationId: l.location_id,
                    lotNo: l.lot_no ?? '',
                    serialNo:
                      l.serial_no ?? (l.notes?.startsWith('serial:') ? l.notes.slice(7) : ''),
                    quantityChange: plain(l.quantity_change),
                    unitCost: plain(l.unit_cost),
                    notes: l.notes?.startsWith('serial:') ? '' : (l.notes ?? ''),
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
        {canManage && a.status === 'pending_approval' && (
          <button disabled={action.busy} onClick={() => act('withdraw')}>
            Withdraw
          </button>
        )}
        {canManage && a.status === 'approved' && (
          <button className="primary" disabled={action.busy} onClick={() => act('post')}>
            Post to stock
          </button>
        )}
        {canManage && ['draft', 'rejected', 'approved'].includes(a.status) && (
          <button
            disabled={action.busy}
            onClick={() => window.confirm('Cancel this adjustment?') && act('cancel')}
          >
            Cancel
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      <Card>
        <dl className="facts">
          <dt>Warehouse</dt>
          <dd>{a.warehouse_code}</dd>
          <dt>Reason</dt>
          <dd>{a.reason}</dd>
          {a.count_session_id && (
            <>
              <dt>From count</dt>
              <dd>
                <Link to={`/stock-counts/${a.count_session_id}`}>{a.count_number}</Link>
              </dd>
            </>
          )}
          <dt>Value change</dt>
          <dd>{money(a.value_change, 'AED')}</dd>
          {a.posted_at && (
            <>
              <dt>Posted</dt>
              <dd>{new Date(a.posted_at).toLocaleString('en-GB')}</dd>
            </>
          )}
        </dl>
      </Card>
      <Card title="Lines">
        {editing ? (
          <>
            <AdjustmentLines lines={editing} setLines={setEditing} locations={locations} />
            <div className="buttons">
              <button
                className="primary"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    setData(
                      await api<Adjustment>(`/stock-adjustments/${id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ lines: adjBody(editing) }),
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
          </>
        ) : (
          <table className="lines">
            <thead>
              <tr>
                <th>Product</th>
                <th>Location</th>
                <th>Lot / serial</th>
                <th className="num">Change</th>
                <th className="num">Unit cost</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {a.lines.map((l) => (
                <tr key={l.id}>
                  <td>
                    <strong>{l.sku}</strong> <span className="muted">{l.product_name}</span>
                  </td>
                  <td>{l.location_code}</td>
                  <td>
                    {l.lot_no ??
                      l.serial_no ??
                      (l.notes?.startsWith('serial:') ? l.notes.slice(7) : '–')}
                  </td>
                  <td className="num">
                    {Number(l.quantity_change) > 0 ? '+' : ''}
                    {num(l.quantity_change)} {l.uom}
                  </td>
                  <td className="num">{num(l.unit_cost)}</td>
                  <td>{l.notes?.startsWith('serial:') ? '' : (l.notes ?? '')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <ApprovalCard
        approval={a.approval}
        note={
          <>
            Approval amount: value of gains and losses together, {money(a.approval_amount, 'AED')}
          </>
        }
      />
    </section>
  );
}

interface Count {
  id: string;
  number: string;
  status: string;
  warehouse_id: string;
  warehouse_code: string;
  location_code: string | null;
  adjustment_id: string | null;
  adjustment_number: string | null;
  adjustment_status: string | null;
  notes: string | null;
  created_at: string;
  completed_at: string | null;
  lines: {
    id: string;
    product_id: string;
    sku: string;
    product_name: string;
    uom: string;
    location_id: string;
    location_code: string;
    lot_no: string | null;
    system_qty: string;
    counted_qty: string | null;
  }[];
}

export function CountList({ canManage }: { canManage: boolean }) {
  const { data, error } = useApi<Count[]>('/stock-counts');
  const warehouses = useWarehouses();
  const [f, setF] = useState({ warehouseId: '', locationId: '' });
  const action = useAction();
  const wh = warehouses.find((w) => w.id === f.warehouseId) ?? warehouses[0];
  return (
    <section>
      <div className="toolbar">
        <h2>Stock counts</h2>
      </div>
      {canManage && (
        <Card title="Start a count">
          <p className="muted small">
            The system quantities are frozen when the count starts. Avoid moving stock in the
            counted locations until the count is complete. Differences become an adjustment for
            approval.
          </p>
          <div className="form inline">
            <select
              value={wh?.id ?? ''}
              onChange={(e) => setF({ warehouseId: e.target.value, locationId: '' })}
            >
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.code}
                </option>
              ))}
            </select>
            <select
              value={f.locationId}
              onChange={(e) => setF({ ...f, locationId: e.target.value })}
            >
              <option value="">Whole warehouse</option>
              {(wh?.locations ?? [])
                .filter((l) => l.kind === 'storage' && l.is_active)
                .map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.code}
                  </option>
                ))}
            </select>
            <button
              className="primary"
              disabled={!wh || action.busy}
              onClick={() =>
                action.run(async () => {
                  const c = await post<{ id: string }>('/stock-counts', {
                    warehouseId: wh!.id,
                    locationId: f.locationId || null,
                  });
                  go(`/stock-counts/${c.id}`);
                })
              }
            >
              Start count
            </button>
          </div>
          <ErrorText error={action.error} />
        </Card>
      )}
      <ErrorText error={error} />
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>Scope</th>
            <th>Started</th>
            <th>Status</th>
            <th>Adjustment</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((c) => (
            <tr key={c.id} className="click" onClick={() => go(`/stock-counts/${c.id}`)}>
              <td>
                <strong>{c.number}</strong>
              </td>
              <td>
                {c.warehouse_code}
                {c.location_code && `/${c.location_code}`}
              </td>
              <td>{date(c.created_at)}</td>
              <td>
                <Status value={c.status} />
              </td>
              <td>{c.adjustment_number ?? '–'}</td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={5} className="muted">
                No counts yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

export function CountPage({ id, canManage }: { id: string; canManage: boolean }) {
  const { data: c, error, setData } = useApi<Count>(`/stock-counts/${id}`);
  const warehouses = useWarehouses();
  const products = useProducts(canManage);
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [extra, setExtra] = useState({ productId: '', locationId: '', lotNo: '', qty: '' });
  const action = useAction();
  const lineKey = useMemo(() => (l: Count['lines'][number]) => l.id, []);
  if (!c) return <ErrorText error={error} />;
  const open = c.status === 'open' && canManage;
  const locations = (warehouses.find((w) => w.id === c.warehouse_id)?.locations ?? []).filter(
    (l) => l.kind === 'storage' && l.is_active,
  );
  const save = (lines: object[]) =>
    action.run(async () => {
      setData(
        await api<Count>(`/stock-counts/${id}/lines`, {
          method: 'PUT',
          body: JSON.stringify({ lines }),
        }),
      );
      setCounted({});
    });
  const changed = c.lines.filter(
    (l) => counted[lineKey(l)] !== undefined && counted[lineKey(l)] !== '',
  );
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/stock-counts">← Counts</Link>
      </div>
      <div className="toolbar">
        <h2>
          {c.number}{' '}
          <span className="muted">
            {c.warehouse_code}
            {c.location_code && `/${c.location_code}`}
          </span>
        </h2>
        <Status value={c.status} />
        <span className="grow" />
        {open && (
          <>
            <button
              className="primary"
              disabled={action.busy || changed.length > 0}
              title={changed.length ? 'Save the counted quantities first' : ''}
              onClick={() =>
                window.confirm(
                  'Complete the count? Lines not counted are taken as matching the system.',
                ) &&
                action.run(async () => setData(await post<Count>(`/stock-counts/${id}/complete`)))
              }
            >
              Complete count
            </button>
            <button
              disabled={action.busy}
              onClick={() =>
                window.confirm('Cancel this count?') &&
                action.run(async () => setData(await post<Count>(`/stock-counts/${id}/cancel`)))
              }
            >
              Cancel
            </button>
          </>
        )}
      </div>
      <ErrorText error={action.error} />
      {c.adjustment_id && (
        <p>
          Differences went to adjustment{' '}
          <Link to={`/stock-adjustments/${c.adjustment_id}`}>{c.adjustment_number}</Link>{' '}
          {c.adjustment_status && <Status value={c.adjustment_status} />}
        </p>
      )}
      <Card title="Count sheet">
        <p className="muted small">
          Serial-numbered items are counted by scanning them on the Stock page, not here.
        </p>
        <table className="lines">
          <thead>
            <tr>
              <th>Location</th>
              <th>Product</th>
              <th>Lot</th>
              <th className="num">System</th>
              <th className="num">Counted</th>
              <th className="num">Difference</th>
            </tr>
          </thead>
          <tbody>
            {c.lines.map((l) => {
              const v = counted[lineKey(l)];
              const q = v !== undefined && v !== '' ? v : l.counted_qty;
              const diff = q === null ? null : Number(q) - Number(l.system_qty);
              return (
                <tr key={l.id}>
                  <td>{l.location_code}</td>
                  <td>
                    <strong>{l.sku}</strong> <span className="muted">{l.product_name}</span>
                  </td>
                  <td>{l.lot_no ?? '–'}</td>
                  <td className="num">
                    {num(l.system_qty)} {l.uom}
                  </td>
                  <td>
                    {open ? (
                      <input
                        className="num"
                        placeholder={l.counted_qty === null ? '' : plain(l.counted_qty)}
                        value={v ?? ''}
                        onChange={(e) => setCounted({ ...counted, [lineKey(l)]: e.target.value })}
                      />
                    ) : (
                      <span className="num">
                        {l.counted_qty === null ? '–' : num(l.counted_qty)}
                      </span>
                    )}
                  </td>
                  <td className="num">
                    {diff === null || diff === 0 ? (
                      ''
                    ) : (
                      <strong>{diff > 0 ? `+${num(diff)}` : num(diff)}</strong>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {open && (
          <>
            <div className="buttons">
              <button
                className="primary"
                disabled={action.busy || !changed.length}
                onClick={() =>
                  save(
                    changed.map((l) => ({
                      productId: l.product_id,
                      locationId: l.location_id,
                      lotNo: l.lot_no,
                      countedQty: counted[lineKey(l)],
                    })),
                  )
                }
              >
                Save counted quantities
              </button>
            </div>
            <p className="muted small">Found something not on the sheet? Add it:</p>
            <div className="form inline">
              <select
                value={extra.productId}
                onChange={(e) => setExtra({ ...extra, productId: e.target.value })}
              >
                <option value="">Product…</option>
                {products
                  .filter((p) => p.tracking !== 'serial')
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.sku}
                    </option>
                  ))}
              </select>
              <select
                value={extra.locationId}
                onChange={(e) => setExtra({ ...extra, locationId: e.target.value })}
              >
                <option value="">Location…</option>
                {locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.code}
                  </option>
                ))}
              </select>
              <input
                placeholder="Lot (if any)"
                value={extra.lotNo}
                onChange={(e) => setExtra({ ...extra, lotNo: e.target.value })}
              />
              <input
                placeholder="Counted"
                value={extra.qty}
                onChange={(e) => setExtra({ ...extra, qty: e.target.value })}
              />
              <button
                disabled={action.busy || !extra.productId || !extra.locationId || !extra.qty}
                onClick={() => {
                  void save([
                    {
                      productId: extra.productId,
                      locationId: extra.locationId,
                      lotNo: extra.lotNo || null,
                      countedQty: extra.qty,
                    },
                  ]);
                  setExtra({ productId: '', locationId: '', lotNo: '', qty: '' });
                }}
              >
                Add
              </button>
            </div>
          </>
        )}
      </Card>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Warehouses, locations, reorder rules and labels
// ---------------------------------------------------------------------------

export function WarehousesPage({ canManage }: { canManage: boolean }) {
  const { data, error, reload } = useApi<Warehouse[]>('/warehouses');
  const [selected, setSelected] = useState('');
  const [nw, setNw] = useState({ code: '', name: '' });
  const action = useAction();
  const id = selected || data?.[0]?.id || '';
  return (
    <section>
      <InspectionRules canManage={canManage} />
      <div className="toolbar">
        <h2>Warehouses and locations</h2>
      </div>
      <ErrorText error={error ?? action.error} />
      <div className="tabs">
        {data?.map((w) => (
          <button
            key={w.id}
            className={w.id === id ? 'active' : ''}
            onClick={() => setSelected(w.id)}
          >
            {w.code} <span className="muted">{w.name}</span>
          </button>
        ))}
      </div>
      {canManage && (
        <div className="form inline">
          <input
            placeholder="New warehouse code"
            value={nw.code}
            onChange={(e) => setNw({ ...nw, code: e.target.value })}
          />
          <input
            placeholder="Name"
            value={nw.name}
            onChange={(e) => setNw({ ...nw, name: e.target.value })}
          />
          <button
            disabled={action.busy || !nw.code || !nw.name}
            onClick={() =>
              action.run(async () => {
                const w = await post<Warehouse>('/warehouses', nw);
                setNw({ code: '', name: '' });
                await reload();
                setSelected(w.id);
              })
            }
          >
            Add warehouse
          </button>
        </div>
      )}
      {id && <WarehouseDetail key={id} id={id} canManage={canManage} />}
      <ReorderRules canManage={canManage} warehouses={data ?? []} />
    </section>
  );
}

function WarehouseDetail({ id, canManage }: { id: string; canManage: boolean }) {
  const { data: w, setData, error } = useApi<Warehouse>(`/warehouses/${id}`);
  const [f, setF] = useState({
    code: '',
    name: '',
    kind: 'storage',
    zone: '',
    rack: '',
    shelf: '',
    bin: '',
  });
  const [chosen, setChosen] = useState<string[]>([]);
  const action = useAction();
  if (!w) return <ErrorText error={error} />;
  return (
    <Card
      title={`Locations in ${w.code}`}
      actions={
        <button
          disabled={!chosen.length}
          onClick={() => go(`/labels/location/${chosen.join(',')}`)}
        >
          Print labels ({chosen.length})
        </button>
      }
    >
      <table>
        <thead>
          <tr>
            <th>
              <input
                type="checkbox"
                checked={chosen.length === (w.locations ?? []).length && chosen.length > 0}
                onChange={(e) =>
                  setChosen(e.target.checked ? (w.locations ?? []).map((l) => l.id) : [])
                }
              />
            </th>
            <th>Code</th>
            <th>Name</th>
            <th>Kind</th>
            <th>Zone / rack / shelf / bin</th>
            <th>Barcode</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {w.locations?.map((l) => (
            <tr key={l.id} className={l.is_active ? '' : 'inactive'}>
              <td>
                <input
                  type="checkbox"
                  checked={chosen.includes(l.id)}
                  onChange={(e) =>
                    setChosen(
                      e.target.checked ? [...chosen, l.id] : chosen.filter((x) => x !== l.id),
                    )
                  }
                />
              </td>
              <td>
                <strong>{l.code}</strong>
              </td>
              <td>{l.name ?? '–'}</td>
              <td>{l.kind}</td>
              <td>{[l.zone, l.rack, l.shelf, l.bin].filter(Boolean).join(' / ') || '–'}</td>
              <td className="muted">{l.barcode}</td>
              <td>
                {canManage && !['RECV', 'QC', 'REJ'].includes(l.code) && (
                  <button
                    className="link"
                    onClick={() =>
                      action.run(async () => {
                        await api(`/locations/${l.id}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ isActive: !l.is_active }),
                        });
                        setData(await api<Warehouse>(`/warehouses/${id}`));
                      })
                    }
                  >
                    {l.is_active ? 'Deactivate' : 'Activate'}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {canManage && (
        <div className="form inline">
          <input
            placeholder="Code, e.g. B-01-01"
            value={f.code}
            onChange={(e) => setF({ ...f, code: e.target.value })}
          />
          <input
            placeholder="Name"
            value={f.name}
            onChange={(e) => setF({ ...f, name: e.target.value })}
          />
          <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
            {['storage', 'shipping', 'receiving', 'quarantine', 'rejected'].map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          {(['zone', 'rack', 'shelf', 'bin'] as const).map((k) => (
            <input
              key={k}
              placeholder={k}
              style={{ width: 70 }}
              value={f[k]}
              onChange={(e) => setF({ ...f, [k]: e.target.value })}
            />
          ))}
          <button
            disabled={action.busy || !f.code}
            onClick={() =>
              action.run(async () => {
                setData(
                  await post<Warehouse>(`/warehouses/${id}/locations`, {
                    code: f.code,
                    name: f.name || null,
                    kind: f.kind,
                    zone: f.zone || null,
                    rack: f.rack || null,
                    shelf: f.shelf || null,
                    bin: f.bin || null,
                  }),
                );
                setF({ ...f, code: '', name: '', bin: '' });
              })
            }
          >
            Add location
          </button>
        </div>
      )}
      <ErrorText error={action.error} />
    </Card>
  );
}

function ReorderRules({ canManage, warehouses }: { canManage: boolean; warehouses: Warehouse[] }) {
  const { data, reload } = useApi<
    {
      id: string;
      product_id: string;
      warehouse_id: string;
      sku: string;
      product_name: string;
      warehouse_code: string;
      min_qty: string;
      reorder_qty: string;
      is_active: boolean;
    }[]
  >('/reorder-rules');
  const products = useProducts(canManage);
  const [f, setF] = useState({ productId: '', warehouseId: '', minQty: '', reorderQty: '' });
  const action = useAction();
  return (
    <Card title="Reorder levels">
      <p className="muted small">
        When available plus on order falls below the minimum, the product shows on the requisitions
        page with a suggested quantity.
      </p>
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th>Warehouse</th>
            <th className="num">Minimum</th>
            <th className="num">Reorder qty</th>
            <th>Active</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((r) => (
            <tr key={r.id} className={r.is_active ? '' : 'inactive'}>
              <td>
                <strong>{r.sku}</strong> <span className="muted">{r.product_name}</span>
              </td>
              <td>{r.warehouse_code}</td>
              <td className="num">{num(r.min_qty)}</td>
              <td className="num">{num(r.reorder_qty)}</td>
              <td>
                {canManage ? (
                  <input
                    type="checkbox"
                    checked={r.is_active}
                    onChange={(e) =>
                      action.run(async () => {
                        await api('/reorder-rules', {
                          method: 'PUT',
                          body: JSON.stringify({
                            productId: r.product_id,
                            warehouseId: r.warehouse_id,
                            minQty: plain(r.min_qty),
                            reorderQty: plain(r.reorder_qty),
                            isActive: e.target.checked,
                          }),
                        });
                        await reload();
                      })
                    }
                  />
                ) : r.is_active ? (
                  'Yes'
                ) : (
                  'No'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {canManage && (
        <div className="form inline">
          <select value={f.productId} onChange={(e) => setF({ ...f, productId: e.target.value })}>
            <option value="">Product…</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.sku}
              </option>
            ))}
          </select>
          <select
            value={f.warehouseId}
            onChange={(e) => setF({ ...f, warehouseId: e.target.value })}
          >
            <option value="">Warehouse…</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code}
              </option>
            ))}
          </select>
          <input
            placeholder="Minimum"
            value={f.minQty}
            onChange={(e) => setF({ ...f, minQty: e.target.value })}
          />
          <input
            placeholder="Reorder qty"
            value={f.reorderQty}
            onChange={(e) => setF({ ...f, reorderQty: e.target.value })}
          />
          <button
            disabled={action.busy || !f.productId || !f.warehouseId || !f.minQty || !f.reorderQty}
            onClick={() =>
              action.run(async () => {
                await api('/reorder-rules', { method: 'PUT', body: JSON.stringify(f) });
                setF({ productId: '', warehouseId: '', minQty: '', reorderQty: '' });
                await reload();
              })
            }
          >
            Save rule
          </button>
        </div>
      )}
      <ErrorText error={action.error} />
    </Card>
  );
}

/** Printable QR labels (browser print), or ZPL for a label printer. */
export function LabelsPage({ type, ids }: { type: string; ids: string }) {
  const { data, error } = useApi<{ payload: string; title: string; subtitle: string | null }[]>(
    `/stock/labels?type=${encodeURIComponent(type)}&ids=${encodeURIComponent(ids)}`,
  );
  const [images, setImages] = useState<string[]>([]);
  const action = useAction();
  useEffect(() => {
    if (!data) return;
    void Promise.all(data.map((l) => QRCode.toDataURL(l.payload, { margin: 1, width: 260 }))).then(
      setImages,
    );
  }, [data]);
  const zpl = () =>
    action.run(async () => {
      const res = await fetch(`/api/v1/stock/labels?type=${type}&ids=${ids}&format=zpl`, {
        headers: await authHeaders(),
      });
      if (!res.ok) throw new Error(`Could not get ZPL (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = `labels-${type}.zpl`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    });
  return (
    <section>
      <div className="toolbar no-print">
        <button className="link" onClick={() => window.history.back()}>
          ← Back
        </button>
        <h2>Labels</h2>
        <span className="grow" />
        <button className="primary" onClick={() => window.print()}>
          Print
        </button>
        <button disabled={action.busy} onClick={zpl}>
          Download ZPL (label printer)
        </button>
      </div>
      <ErrorText error={error ?? action.error} />
      <div className="labels">
        {data?.map((l, i) => (
          <div key={l.payload} className="label">
            {images[i] && <img src={images[i]} alt={l.payload} />}
            <div>
              <strong>{l.title}</strong>
            </div>
            {l.subtitle && <div className="small">{l.subtitle}</div>}
            <div className="code">{l.payload}</div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Incoming inspection rules (G18). */
function InspectionRules({ canManage }: { canManage: boolean }) {
  const { data, setData, error } = useApi<{
    inspect_categories: string[];
    inspect_project_goods: boolean;
  }>('/inventory/settings');
  const [cats, setCats] = useState<string | null>(null);
  const action = useAction();
  if (!data) return <ErrorText error={error} />;
  const save = (body: object) =>
    action.run(async () => {
      setData(await api('/inventory/settings', { method: 'PUT', body: JSON.stringify(body) }));
      setCats(null);
    });
  return (
    <Card title="Incoming inspection">
      <p className="muted small">
        Goods are received into quarantine and must pass inspection before use when the item is
        marked "requires inspection", when its category is listed here, or (if ticked) when it was
        bought for a customer order. Accepted goods for an order are reserved to it.
      </p>
      <label>
        <input
          type="checkbox"
          checked={data.inspect_project_goods}
          disabled={!canManage || action.busy}
          onChange={(e) => save({ inspectProjectGoods: e.target.checked })}
        />{' '}
        Inspect everything bought for a customer order
      </label>
      <Field label="Item categories always inspected (comma separated)" wide>
        <input
          value={cats ?? data.inspect_categories.join(', ')}
          disabled={!canManage}
          onChange={(e) => setCats(e.target.value)}
        />
      </Field>
      {canManage && cats !== null && (
        <button
          className="primary"
          disabled={action.busy}
          onClick={() =>
            save({
              inspectCategories: cats
                .split(',')
                .map((c) => c.trim())
                .filter(Boolean),
            })
          }
        >
          Save categories
        </button>
      )}
      <ErrorText error={action.error} />
    </Card>
  );
}
