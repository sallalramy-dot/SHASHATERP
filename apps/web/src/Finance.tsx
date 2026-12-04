import { useState } from 'react';
import { RecordTimeline } from './Timeline';
import { EmailButton } from './EmailDocument';
import { api, can } from './api';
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
  num,
  openPdf,
  plain,
  post,
  Status,
  useAction,
  useApi,
} from './ui';
import { currentUserId } from './api';
import { DataTable, type Column } from './DataTable';
import { t } from './i18n';
import { Icon } from './icons';
import { LEGACY_PREFIX, legacyStatus, openRow, partyOf, useLegacyRows, withLegacy } from './Legacy';

// ---------------------------------------------------------------------------
// Shared lookups
// ---------------------------------------------------------------------------

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
  parent_id: string | null;
  is_postable: boolean;
  is_active: boolean;
}
interface TaxCode {
  id: string;
  code: string;
  name: string;
  direction: 'output' | 'input';
  kind: string;
  rate: string;
  is_active: boolean;
}
interface BankAccount {
  id: string;
  code: string;
  name: string;
  bank_name: string | null;
  iban: string | null;
  currency: string;
  account_code: string;
  book_balance: string;
  is_active: boolean;
}
interface Party {
  id: string;
  code: string;
  name: string;
}

const useAccounts = () => useApi<Account[]>('/finance/accounts').data ?? [];
const useTaxCodes = () => useApi<TaxCode[]>('/finance/tax-codes').data ?? [];
const useBanks = () => useApi<BankAccount[]>('/finance/bank-accounts').data ?? [];
const today = () => new Date().toISOString().slice(0, 10);
const patch = <T,>(path: string, body: object) =>
  api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });

function AccountSelect({
  accounts,
  value,
  onChange,
  filter,
}: {
  accounts: Account[];
  value: string;
  onChange: (v: string) => void;
  filter?: (a: Account) => boolean;
}) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">–</option>
      {accounts
        .filter((a) => a.is_postable && a.is_active && (!filter || filter(a)))
        .map((a) => (
          <option key={a.id} value={a.id}>
            {a.code} {a.name}
          </option>
        ))}
    </select>
  );
}

function Totals({
  subtotal,
  vat,
  total,
  currency,
  paid,
}: {
  subtotal: string;
  vat: string;
  total: string;
  currency: string;
  paid?: string;
}) {
  return (
    <div className="totals">
      <dl>
        <dt>Net</dt>
        <dd>{money(subtotal, currency)}</dd>
        <dt>VAT</dt>
        <dd>{money(vat)}</dd>
        <dt>
          <strong>Total</strong>
        </dt>
        <dd>
          <strong>{money(total, currency)}</strong>
        </dd>
        {paid !== undefined && (
          <>
            <dt>Paid / applied</dt>
            <dd>{money(paid)}</dd>
            <dt>Balance</dt>
            <dd>{money(Number(total) - Number(paid))}</dd>
          </>
        )}
      </dl>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------

interface Dashboard {
  today: string;
  receivables: Record<string, string>;
  payables: Record<string, string>;
  revenue_ytd: string;
  gross_profit_ytd: string;
  net_profit_ytd: string;
  banks: { id: string; code: string; name: string; currency: string; balance: string }[];
}

export function FinanceHome() {
  const { data: d, error } = useApi<Dashboard>('/finance/dashboard');
  const bucket = (r: Record<string, string>) =>
    ['current', '1_30', '31_60', '61_90', 'over_90'].map((b) => (
      <span key={b}>
        {b === 'current' ? 'Not due' : b === 'over_90' ? '90+ days' : `${b.replace('_', '–')} days`}{' '}
        {money(r[b])}
        {' · '}
      </span>
    ));
  return (
    <section>
      <div className="toolbar">
        <h2>Finance</h2>
      </div>
      <ErrorText error={error} />
      {d && (
        <>
          <Card title="Year to date">
            <dl className="facts">
              <dt>Revenue</dt>
              <dd>{money(d.revenue_ytd, 'AED')}</dd>
              <dt>Gross profit</dt>
              <dd>{money(d.gross_profit_ytd)}</dd>
              <dt>Net profit</dt>
              <dd>{money(d.net_profit_ytd)}</dd>
            </dl>
          </Card>
          <Card title={<Link to="/finance-reports">Receivables {money(d.receivables.total)}</Link>}>
            <p className="muted small">{bucket(d.receivables)}</p>
          </Card>
          <Card title={<Link to="/finance-reports">Payables {money(d.payables.total)}</Link>}>
            <p className="muted small">{bucket(d.payables)}</p>
          </Card>
          <Card title="Bank balances (book)">
            <table className="lines">
              <tbody>
                {d.banks.map((b) => (
                  <tr key={b.id} className="click" onClick={() => go(`/banking/${b.id}`)}>
                    <td>{b.code}</td>
                    <td>{b.name}</td>
                    <td className="num">{money(b.balance, b.currency)}</td>
                  </tr>
                ))}
                {!d.banks.length && (
                  <tr>
                    <td className="muted">No bank accounts yet. Add one under Finance settings.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Line editor shared by invoices and bills
// ---------------------------------------------------------------------------

interface EditLine {
  description: string;
  quantity: string;
  unitPrice: string;
  taxCodeId: string;
  accountId: string;
  purchaseOrderLineId?: string | null;
  salesOrderLineId?: string | null;
}

function LinesEditor({
  lines,
  setLines,
  direction,
  accounts,
  taxCodes,
}: {
  lines: EditLine[];
  setLines: (l: EditLine[]) => void;
  direction: 'output' | 'input';
  accounts: Account[];
  taxCodes: TaxCode[];
}) {
  const set = (i: number, k: keyof EditLine, v: string) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const codes = taxCodes.filter((t) => t.direction === direction && t.is_active);
  const rate = (id: string) => Number(codes.find((t) => t.id === id)?.rate ?? 0);
  const net = lines.reduce((s, l) => s + Number(l.quantity || 0) * Number(l.unitPrice || 0), 0);
  const vat = lines.reduce(
    (s, l) => s + (Number(l.quantity || 0) * Number(l.unitPrice || 0) * rate(l.taxCodeId)) / 100,
    0,
  );
  return (
    <>
      <div className="scroll">
        <table className="lines">
          <thead>
            <tr>
              <th>Description</th>
              <th className="num">Qty</th>
              <th className="num">Unit price</th>
              <th>VAT</th>
              <th>Account</th>
              <th className="num">Net</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={i}>
                <td>
                  <input
                    value={l.description}
                    onChange={(e) => set(i, 'description', e.target.value)}
                  />
                </td>
                <td className="num">
                  <input
                    value={l.quantity}
                    size={6}
                    onChange={(e) => set(i, 'quantity', e.target.value)}
                  />
                </td>
                <td className="num">
                  <input
                    value={l.unitPrice}
                    size={10}
                    onChange={(e) => set(i, 'unitPrice', e.target.value)}
                  />
                </td>
                <td>
                  <select value={l.taxCodeId} onChange={(e) => set(i, 'taxCodeId', e.target.value)}>
                    <option value="">Default</option>
                    {codes.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.code} {Number(t.rate)}%
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  {l.purchaseOrderLineId || l.salesOrderLineId ? (
                    <span className="muted small">from order</span>
                  ) : (
                    <AccountSelect
                      accounts={accounts}
                      value={l.accountId}
                      onChange={(v) => set(i, 'accountId', v)}
                      filter={(a) =>
                        direction === 'output'
                          ? a.type === 'revenue'
                          : ['expense', 'asset'].includes(a.type)
                      }
                    />
                  )}
                </td>
                <td className="num">{money(Number(l.quantity || 0) * Number(l.unitPrice || 0))}</td>
                <td>
                  <button onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="buttons">
        <button
          onClick={() =>
            setLines([
              ...lines,
              { description: '', quantity: '1', unitPrice: '', taxCodeId: '', accountId: '' },
            ])
          }
        >
          Add line
        </button>
        <span className="grow" />
        <span className="muted">
          Net {money(net)} · VAT {money(vat)} · Total {money(net + vat)}
        </span>
      </div>
    </>
  );
}

const linesBody = (lines: EditLine[]) =>
  lines.map((l) => ({
    description: l.description,
    quantity: l.quantity,
    unitPrice: l.unitPrice,
    taxCodeId: l.taxCodeId || null,
    accountId: l.purchaseOrderLineId || l.salesOrderLineId ? null : l.accountId || null,
    ...(l.purchaseOrderLineId && { purchaseOrderLineId: l.purchaseOrderLineId }),
    ...(l.salesOrderLineId && { salesOrderLineId: l.salesOrderLineId }),
  }));

// ---------------------------------------------------------------------------
// Customer invoices
// ---------------------------------------------------------------------------

interface InvoiceRow {
  id: string;
  number: string | null;
  kind: 'invoice' | 'credit_note';
  status: string;
  customer_name: string;
  project_code: string | null;
  invoice_date: string;
  due_date: string | null;
  currency: string;
  total: string;
  amount_paid: string;
}
interface InvoiceLine {
  id: string;
  line_no: number;
  description: string;
  quantity: string;
  uom: string | null;
  unit_price: string;
  line_total: string;
  vat_amount: string;
  tax_code: string;
  tax_code_id: string;
  account_id: string;
  account_code: string;
  account_name: string;
  project_code: string | null;
  wbs_code: string | null;
  sales_order_line_id: string | null;
}
interface Invoice extends InvoiceRow {
  customer_id: string;
  customer_trn: string | null;
  sales_order_id: string | null;
  sales_order_number: string | null;
  project_id: string | null;
  original_invoice_id: string | null;
  original_invoice_number: string | null;
  milestone_exception?: string | null;
  milestone_name: string | null;
  journal_id: string | null;
  journal_number: string | null;
  emirate: string | null;
  customer_reference: string | null;
  payment_terms: string | null;
  subtotal: string;
  vat_amount: string;
  total_base: string;
  fx_rate: string;
  balance: string;
  notes: string | null;
  reason: string | null;
  lines: InvoiceLine[];
  allocations: {
    id: string;
    amount: string;
    payment_id: string | null;
    payment_number: string | null;
    payment_date: string | null;
    credit_note_id: string | null;
    credit_note_number: string | null;
    invoice_id: string | null;
    invoice_number: string | null;
  }[];
  credit_notes: { id: string; number: string | null; status: string; total: string }[];
  approval: ApprovalSummary | null;
}

export function InvoiceList({ canManage }: { canManage: boolean }) {
  const [adding, setAdding] = useState(false);
  const live = useApi<InvoiceRow[]>('/finance/invoices');
  // Invoices from before the ERP: listed for reference, never posted or open.
  const legacy = useLegacyRows<InvoiceRow>('customer_invoice', (d) => ({
    id: LEGACY_PREFIX + d.id,
    number: d.number,
    kind: 'invoice',
    status: legacyStatus(d),
    customer_name: partyOf(d),
    project_code: d.project_ref,
    invoice_date: d.document_date ?? '',
    due_date: null,
    currency: d.currency,
    total: d.total_amount ?? '0',
    amount_paid: '0',
  }));
  const data = withLegacy(live.data, legacy);
  const error = live.error;
  const today = new Date().toISOString().slice(0, 10);
  const open = (i: InvoiceRow) =>
    ['posted', 'partially_paid'].includes(i.status) ? Number(i.total) - Number(i.amount_paid) : 0;
  const overdue = (i: InvoiceRow) => open(i) > 0 && !!i.due_date && i.due_date < today;
  const columns: Column<InvoiceRow>[] = [
    {
      key: 'number',
      label: t('Number'),
      value: (i) => i.number ?? t('Draft'),
      render: (i) => (
        <>
          <strong>{i.number ?? t('Draft')}</strong>
          {i.kind === 'credit_note' && <div className="muted">{t('Credit note')}</div>}
        </>
      ),
    },
    {
      key: 'kind',
      label: t('Type'),
      value: (i) => (i.kind === 'credit_note' ? t('Credit note') : t('Invoice')),
      facet: true,
      hidden: true,
    },
    {
      key: 'customer',
      label: t('Customer'),
      value: (i) => i.customer_name,
      facet: true,
      render: (i) => (
        <>
          {i.customer_name}
          {i.project_code && <div className="muted">{i.project_code}</div>}
        </>
      ),
    },
    {
      key: 'date',
      label: t('Date'),
      value: (i) => i.invoice_date,
      kind: 'date',
      render: (i) => date(i.invoice_date),
    },
    {
      key: 'due',
      label: t('Due'),
      value: (i) => i.due_date,
      kind: 'date',
      render: (i) => <span className={overdue(i) ? 'bad-text' : ''}>{date(i.due_date)}</span>,
    },
    {
      key: 'overdue',
      label: t('Payment'),
      value: (i) =>
        overdue(i) ? t('Overdue') : open(i) > 0 ? t('Not yet due') : t('Settled or not posted'),
      facet: true,
      hidden: true,
    },
    {
      key: 'status',
      label: t('Status'),
      value: (i) => i.status,
      kind: 'status',
      facet: true,
      render: (i) => <Status value={i.status} />,
    },
    {
      key: 'total',
      label: t('Total'),
      value: (i) => (i.kind === 'credit_note' ? -Number(i.total) : Number(i.total)),
      kind: 'money',
      render: (i) => (
        <>
          {i.kind === 'credit_note' && '– '}
          {money(i.total, i.currency)}
        </>
      ),
    },
    {
      key: 'open',
      label: t('Open'),
      value: (i) => open(i) || null,
      kind: 'money',
      total: true,
    },
  ];
  return (
    <>
      <DataTable
        listKey="invoices"
        title={t('Customer invoices')}
        rows={data}
        error={error}
        columns={columns}
        rowKey={(i) => i.id}
        onOpen={(i) => openRow(i, (id) => `/invoices/${id}`)}
        userId={currentUserId() ?? undefined}
        presets={[
          { name: 'Unpaid', state: { filters: { status: ['posted', 'partially_paid'] } } },
          { name: 'Overdue', state: { filters: { overdue: [t('Overdue')] } } },
          { name: 'Drafts', state: { filters: { status: ['draft', 'pending_approval'] } } },
          {
            name: 'By customer',
            state: { group: 'customer', filters: { status: ['posted', 'partially_paid'] } },
          },
          { name: 'Before the ERP', state: { filters: { status: ['legacy'] } } },
        ]}
        empty={t('No invoices. Invoice a sales order or a project milestone, or create one here.')}
        actions={
          canManage && (
            <button className="primary" onClick={() => setAdding(true)}>
              <Icon name="plus" size={16} /> {t('New invoice')}
            </button>
          )
        }
        intro={adding && <NewInvoice onCancel={() => setAdding(false)} />}
      />
    </>
  );
}

function NewInvoice({ onCancel }: { onCancel: () => void }) {
  const customers = useApi<Party[]>('/customers').data;
  const accounts = useAccounts();
  const taxCodes = useTaxCodes();
  const [customerId, setCustomerId] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(today());
  const [reference, setReference] = useState('');
  const [lines, setLines] = useState<EditLine[]>([
    { description: '', quantity: '1', unitPrice: '', taxCodeId: '', accountId: '' },
  ]);
  const action = useAction();
  return (
    <Card title="New customer invoice">
      <div className="grid">
        <Field label="Customer">
          <select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">–</option>
            {customers?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code} {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Invoice date">
          <input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} />
        </Field>
        <Field label="Customer reference / PO">
          <input value={reference} onChange={(e) => setReference(e.target.value)} />
        </Field>
      </div>
      <LinesEditor
        lines={lines}
        setLines={setLines}
        direction="output"
        accounts={accounts}
        taxCodes={taxCodes}
      />
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !customerId}
          onClick={() =>
            action.run(async () => {
              const inv = await post<{ id: string }>('/finance/invoices', {
                customerId,
                invoiceDate,
                customerReference: reference || null,
                lines: linesBody(lines),
              });
              go(`/invoices/${inv.id}`);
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

export function InvoicePage({ id, canManage }: { id: string; canManage: boolean }) {
  const { data: inv, error, setData, reload } = useApi<Invoice>(`/finance/invoices/${id}`);
  const accounts = useAccounts();
  const taxCodes = useTaxCodes();
  const [editing, setEditing] = useState<EditLine[] | null>(null);
  const [crediting, setCrediting] = useState(false);
  const action = useAction();
  if (!inv) return <ErrorText error={error} />;
  const isCn = inv.kind === 'credit_note';
  const label = isCn ? 'credit note' : 'invoice';
  const act = (path: string, body: object = {}) =>
    action.run(async () => setData(await post<Invoice>(`/finance/invoices/${id}/${path}`, body)));
  const canPost = isCn ? inv.status === 'approved' : inv.status === 'draft';
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/invoices">← Customer invoices</Link>
      </div>
      <div className="toolbar">
        <h2>
          {isCn ? 'Credit note' : 'Invoice'} {inv.number ?? '(draft)'}
        </h2>
        <Status value={inv.status} />
        <span className="grow" />
        {canManage && isCn && inv.status === 'draft' && (
          <button className="primary" disabled={action.busy} onClick={() => act('submit')}>
            Submit for approval
          </button>
        )}
        {canManage && inv.status === 'pending_approval' && (
          <button disabled={action.busy} onClick={() => act('withdraw')}>
            Withdraw
          </button>
        )}
        {!isCn &&
          inv.status === 'draft' &&
          inv.project_id &&
          !inv.milestone_name &&
          !inv.milestone_exception &&
          can('projects.manage') && (
            <button
              disabled={action.busy}
              title="Project work is billed from milestones marked done. Allow this invoice as an exception."
              onClick={() => {
                const reason = window.prompt('Why is this invoice outside the milestones?');
                if (reason) void act('allow-without-milestone', { reason });
              }}
            >
              Allow without milestone
            </button>
          )}
        {inv.milestone_exception && (
          <span className="muted small">Allowed outside milestones: {inv.milestone_exception}</span>
        )}
        {canManage && canPost && (
          <button
            className="primary"
            disabled={action.busy}
            onClick={() => {
              if (
                window.confirm(
                  `Post this ${label}? It gets its number and goes to the ledger; it can then only be reversed with a credit note.`,
                )
              )
                void act('post');
            }}
          >
            Post {label}
          </button>
        )}
        {canManage && inv.status === 'draft' && (
          <>
            <button
              onClick={() =>
                setEditing(
                  inv.lines.map((l) => ({
                    description: l.description,
                    quantity: plain(l.quantity),
                    unitPrice: plain(l.unit_price),
                    taxCodeId: l.tax_code_id,
                    accountId: l.account_id,
                    salesOrderLineId: l.sales_order_line_id,
                  })),
                )
              }
            >
              Edit lines
            </button>
            <button
              onClick={() => {
                if (window.confirm(`Cancel this draft ${label}?`)) void act('cancel');
              }}
            >
              Cancel draft
            </button>
          </>
        )}
        {canManage && !isCn && ['posted', 'partially_paid', 'paid'].includes(inv.status) && (
          <button onClick={() => setCrediting(true)}>Credit note</button>
        )}
        <button
          onClick={() => action.run(() => openPdf(`/finance/invoices/${id}/pdf`))}
          disabled={action.busy}
        >
          PDF
        </button>
        {canManage && ['posted', 'partially_paid', 'paid'].includes(inv.status) && (
          <EmailButton type="customer_invoice" id={id} onSent={() => void reload()} />
        )}
      </div>
      <ErrorText error={action.error} />
      <Card>
        <dl className="facts">
          <dt>Customer</dt>
          <dd>
            <Link to={`/customers/${inv.customer_id}`}>{inv.customer_name}</Link>
            {inv.customer_trn && <span className="muted"> · TRN {inv.customer_trn}</span>}
          </dd>
          <dt>Date</dt>
          <dd>
            {date(inv.invoice_date)}
            {inv.due_date && <span className="muted"> · due {date(inv.due_date)}</span>}
          </dd>
          {inv.sales_order_id && (
            <>
              <dt>Sales order</dt>
              <dd>
                <Link to={`/sales-orders/${inv.sales_order_id}`}>{inv.sales_order_number}</Link>
              </dd>
            </>
          )}
          {inv.project_id && (
            <>
              <dt>Project</dt>
              <dd>
                <Link to={`/projects/${inv.project_id}`}>{inv.project_code}</Link>
                {inv.milestone_name && ` · ${inv.milestone_name}`}
              </dd>
            </>
          )}
          {inv.original_invoice_id && (
            <>
              <dt>Credits invoice</dt>
              <dd>
                <Link to={`/invoices/${inv.original_invoice_id}`}>
                  {inv.original_invoice_number}
                </Link>
              </dd>
            </>
          )}
          {inv.reason && (
            <>
              <dt>Reason</dt>
              <dd>{inv.reason}</dd>
            </>
          )}
          <dt>Place of supply</dt>
          <dd>{inv.emirate ? labelOf(inv.emirate) : '–'}</dd>
          {inv.currency !== 'AED' && (
            <>
              <dt>Exchange rate</dt>
              <dd>
                {num(inv.fx_rate)} · {money(inv.total_base, 'AED')}
              </dd>
            </>
          )}
          {inv.journal_id && (
            <>
              <dt>Journal</dt>
              <dd>
                <Link to={`/journals/${inv.journal_id}`}>{inv.journal_number}</Link>
              </dd>
            </>
          )}
        </dl>
      </Card>
      <ApprovalCard approval={inv.approval} />
      {crediting && <CreditNoteForm inv={inv} onCancel={() => setCrediting(false)} />}
      {editing ? (
        <Card title="Lines">
          <LinesEditor
            lines={editing}
            setLines={setEditing}
            direction="output"
            accounts={accounts}
            taxCodes={taxCodes}
          />
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  setData(
                    await patch<Invoice>(`/finance/invoices/${id}`, { lines: linesBody(editing) }),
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
        <Card title="Lines">
          <table className="lines">
            <thead>
              <tr>
                <th>#</th>
                <th>Description</th>
                <th className="num">Qty</th>
                <th className="num">Unit price</th>
                <th>VAT</th>
                <th>Account</th>
                <th className="num">Net</th>
                <th className="num">VAT</th>
              </tr>
            </thead>
            <tbody>
              {inv.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.line_no}</td>
                  <td className="pre">{l.description}</td>
                  <td className="num">
                    {num(l.quantity)} {l.uom}
                  </td>
                  <td className="num">{money(l.unit_price)}</td>
                  <td>{l.tax_code}</td>
                  <td className="muted">{l.account_code}</td>
                  <td className="num">{money(l.line_total)}</td>
                  <td className="num">{money(l.vat_amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Totals
            subtotal={inv.subtotal}
            vat={inv.vat_amount}
            total={inv.total}
            currency={inv.currency}
            paid={inv.amount_paid}
          />
        </Card>
      )}
      {(inv.allocations.length > 0 || inv.credit_notes.length > 0) && (
        <Card title="Payments and credits">
          <table className="lines">
            <tbody>
              {inv.allocations.map((a) => (
                <tr key={a.id}>
                  <td>
                    {a.payment_id ? (
                      <Link to={`/payments/${a.payment_id}`}>{a.payment_number}</Link>
                    ) : a.credit_note_id && a.credit_note_id !== id ? (
                      <Link to={`/invoices/${a.credit_note_id}`}>{a.credit_note_number}</Link>
                    ) : (
                      <Link to={`/invoices/${a.invoice_id}`}>{a.invoice_number}</Link>
                    )}
                  </td>
                  <td>{date(a.payment_date)}</td>
                  <td className="num">{money(a.amount)}</td>
                </tr>
              ))}
              {inv.credit_notes
                .filter((c) => !['posted', 'partially_paid', 'paid'].includes(c.status))
                .map((c) => (
                  <tr key={c.id}>
                    <td>
                      <Link to={`/invoices/${c.id}`}>{c.number ?? 'Draft credit note'}</Link>
                    </td>
                    <td>
                      <Status value={c.status} />
                    </td>
                    <td className="num">{money(c.total)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </Card>
      )}
      <RecordTimeline entityType="customer_invoice" entityId={id} />
    </section>
  );
}

function CreditNoteForm({ inv, onCancel }: { inv: Invoice; onCancel: () => void }) {
  const [reason, setReason] = useState('');
  const [qty, setQty] = useState<Record<string, string>>(
    Object.fromEntries(inv.lines.map((l) => [l.id, plain(l.quantity)])),
  );
  const action = useAction();
  return (
    <Card title="Credit note">
      <p className="muted small">
        Credit all or part of the invoice. It needs approval before it is posted, and is then
        applied to this invoice.
      </p>
      <Field label="Reason" wide>
        <input value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <table className="lines">
        <tbody>
          {inv.lines.map((l) => (
            <tr key={l.id}>
              <td>{l.description}</td>
              <td className="num">
                <input
                  value={qty[l.id]}
                  size={6}
                  onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })}
                />{' '}
                of {num(l.quantity)}
              </td>
              <td className="num">{money(l.unit_price)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !reason}
          onClick={() =>
            action.run(async () => {
              const cn = await post<{ id: string }>(`/finance/invoices/${inv.id}/credit-note`, {
                reason,
                lines: inv.lines
                  .filter((l) => Number(qty[l.id]) > 0)
                  .map((l) => ({
                    description: l.description,
                    quantity: qty[l.id],
                    unitPrice: l.unit_price,
                    taxCodeId: l.tax_code_id,
                    accountId: l.account_id,
                    salesOrderLineId: l.sales_order_line_id,
                  })),
              });
              go(`/invoices/${cn.id}`);
            })
          }
        >
          Create draft credit note
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Supplier bills
// ---------------------------------------------------------------------------

interface BillRow {
  id: string;
  number: string;
  status: string;
  supplier_name: string;
  supplier_invoice_no: string;
  po_number: string | null;
  bill_date: string;
  due_date: string | null;
  currency: string;
  total: string;
  amount_paid: string;
}
interface Bill extends BillRow {
  supplier_id: string;
  purchase_order_id: string | null;
  subtotal: string;
  vat_amount: string;
  fx_rate: string;
  total_base: string;
  balance: string;
  journal_id: string | null;
  match_issues: { line_no: number; issue: string }[] | null;
  notes: string | null;
  lines: {
    id: string;
    line_no: number;
    description: string | null;
    quantity: string;
    unit_price: string;
    line_total: string;
    vat_amount: string;
    tax_code: string;
    tax_code_id: string;
    account_id: string;
    account_code: string;
    purchase_order_line_id: string | null;
    po_number: string | null;
    po_line_no: number | null;
    po_unit_price: string | null;
    po_received_qty: string | null;
    po_billed_qty: string | null;
  }[];
  payments: {
    id: string;
    amount: string;
    payment_id: string;
    payment_number: string | null;
    payment_date: string;
    payment_status: string;
  }[];
}

export function BillList({ canManage }: { canManage: boolean }) {
  const [adding, setAdding] = useState(false);
  const { data, error } = useApi<BillRow[]>('/finance/bills');
  const today = new Date().toISOString().slice(0, 10);
  const open = (b: BillRow) =>
    ['posted', 'partially_paid'].includes(b.status) ? Number(b.total) - Number(b.amount_paid) : 0;
  const columns: Column<BillRow>[] = [
    {
      key: 'number',
      label: t('Number'),
      value: (b) => b.number,
      render: (b) => <strong>{b.number}</strong>,
    },
    {
      key: 'supplier',
      label: t('Supplier / invoice no.'),
      value: (b) => b.supplier_name,
      facet: true,
      render: (b) => (
        <>
          {b.supplier_name}
          <div className="muted">{b.supplier_invoice_no}</div>
        </>
      ),
    },
    { key: 'po', label: t('PO'), value: (b) => b.po_number ?? '' },
    {
      key: 'date',
      label: t('Date'),
      value: (b) => b.bill_date,
      kind: 'date',
      render: (b) => date(b.bill_date),
    },
    {
      key: 'due',
      label: t('Due'),
      value: (b) => b.due_date,
      kind: 'date',
      render: (b) => (
        <span className={open(b) > 0 && !!b.due_date && b.due_date < today ? 'bad-text' : ''}>
          {date(b.due_date)}
        </span>
      ),
    },
    {
      key: 'status',
      label: t('Status'),
      value: (b) => b.status,
      kind: 'status',
      facet: true,
      render: (b) => <Status value={b.status} />,
    },
    {
      key: 'total',
      label: t('Total'),
      value: (b) => b.total,
      kind: 'money',
      render: (b) => money(b.total, b.currency),
    },
    { key: 'open', label: t('Open'), value: (b) => open(b) || null, kind: 'money', total: true },
  ];
  return (
    <DataTable
      listKey="bills"
      title={t('Supplier bills')}
      rows={data}
      error={error}
      columns={columns}
      rowKey={(b) => b.id}
      onOpen={(b) => go(`/bills/${b.id}`)}
      userId={currentUserId() ?? undefined}
      presets={[
        { name: 'Unpaid', state: { filters: { status: ['posted', 'partially_paid'] } } },
        { name: 'Drafts', state: { filters: { status: ['draft'] } } },
        {
          name: 'By supplier',
          state: { group: 'supplier', filters: { status: ['posted', 'partially_paid'] } },
        },
      ]}
      empty={t('No bills yet.')}
      actions={
        canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> {t('New bill')}
          </button>
        )
      }
      intro={adding && <NewBill onCancel={() => setAdding(false)} />}
    />
  );
}

function NewBill({ onCancel }: { onCancel: () => void }) {
  const suppliers = useApi<Party[]>('/suppliers').data;
  const orders =
    useApi<{ id: string; number: string; supplier_name: string; status: string }[]>(
      '/purchase-orders',
    ).data;
  const accounts = useAccounts();
  const taxCodes = useTaxCodes();
  const [mode, setMode] = useState<'po' | 'manual'>('po');
  const [poId, setPoId] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [invoiceNo, setInvoiceNo] = useState('');
  const [billDate, setBillDate] = useState(today());
  const [lines, setLines] = useState<EditLine[]>([
    { description: '', quantity: '1', unitPrice: '', taxCodeId: '', accountId: '' },
  ]);
  const action = useAction();
  const billable = orders?.filter((o) =>
    ['partially_received', 'received', 'closed'].includes(o.status),
  );
  return (
    <Card title="New supplier bill">
      <div className="buttons">
        <label className="check">
          <input type="radio" checked={mode === 'po'} onChange={() => setMode('po')} /> Against a
          purchase order (three-way match)
        </label>
        <label className="check">
          <input type="radio" checked={mode === 'manual'} onChange={() => setMode('manual')} />{' '}
          Expense bill without a PO
        </label>
      </div>
      <div className="grid">
        {mode === 'po' ? (
          <Field label="Purchase order">
            <select value={poId} onChange={(e) => setPoId(e.target.value)}>
              <option value="">–</option>
              {billable?.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.number} {o.supplier_name}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <Field label="Supplier">
            <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">–</option>
              {suppliers?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.code} {s.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label="Supplier invoice number">
          <input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} />
        </Field>
        <Field label="Bill date">
          <input type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} />
        </Field>
      </div>
      {mode === 'manual' && (
        <LinesEditor
          lines={lines}
          setLines={setLines}
          direction="input"
          accounts={accounts}
          taxCodes={taxCodes}
        />
      )}
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !invoiceNo || (mode === 'po' ? !poId : !supplierId)}
          onClick={() =>
            action.run(async () => {
              const b =
                mode === 'po'
                  ? await post<{ id: string }>(`/finance/bills/from-purchase-order/${poId}`, {
                      supplierInvoiceNo: invoiceNo,
                      billDate,
                    })
                  : await post<{ id: string }>('/finance/bills', {
                      supplierId,
                      supplierInvoiceNo: invoiceNo,
                      billDate,
                      lines: linesBody(lines),
                    });
              go(`/bills/${b.id}`);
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

export function BillPage({
  id,
  canManage,
  canAcceptVariance,
}: {
  id: string;
  canManage: boolean;
  canAcceptVariance: boolean;
}) {
  const { data: b, error, setData, reload } = useApi<Bill>(`/finance/bills/${id}`);
  const accounts = useAccounts();
  const taxCodes = useTaxCodes();
  const [editing, setEditing] = useState<EditLine[] | null>(null);
  const [issues, setIssues] = useState<{ line_no: number; issue: string }[] | null>(null);
  const action = useAction();
  if (!b) return <ErrorText error={error} />;
  const doPost = (acceptVariance = false) =>
    action.run(async () => {
      try {
        setData(await post<Bill>(`/finance/bills/${id}/post`, { acceptVariance }));
        setIssues(null);
      } finally {
        // A refused post records the differences on the bill.
        await reload();
      }
    });
  const shownIssues = issues ?? b.match_issues;
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/bills">← Supplier bills</Link>
      </div>
      <div className="toolbar">
        <h2>
          {b.number} <span className="muted">{b.supplier_invoice_no}</span>
        </h2>
        <Status value={b.status} />
        <span className="grow" />
        {canManage && b.status === 'draft' && (
          <>
            <button
              disabled={action.busy}
              onClick={() =>
                action.run(async () =>
                  setIssues(
                    (
                      await post<{ issues: { line_no: number; issue: string }[] }>(
                        `/finance/bills/${id}/match`,
                      )
                    ).issues,
                  ),
                )
              }
            >
              Check match
            </button>
            <button className="primary" disabled={action.busy} onClick={() => doPost()}>
              Post bill
            </button>
            <button
              onClick={() =>
                setEditing(
                  b.lines.map((l) => ({
                    description: l.description ?? '',
                    quantity: plain(l.quantity),
                    unitPrice: plain(l.unit_price),
                    taxCodeId: l.tax_code_id,
                    accountId: l.account_id,
                    purchaseOrderLineId: l.purchase_order_line_id,
                  })),
                )
              }
            >
              Edit lines
            </button>
          </>
        )}
        {canManage &&
          b.status !== 'cancelled' &&
          !['partially_paid', 'paid'].includes(b.status) && (
            <button
              disabled={action.busy}
              onClick={() => {
                const reason = window.prompt(
                  b.status === 'draft'
                    ? 'Cancel this draft? Reason (optional)'
                    : 'Void this posted bill? Its journal is reversed. Reason',
                );
                if (reason === null) return;
                void action.run(async () =>
                  setData(
                    await post<Bill>(`/finance/bills/${id}/cancel`, { reason: reason || null }),
                  ),
                );
              }}
            >
              {b.status === 'draft' ? 'Cancel draft' : 'Void bill'}
            </button>
          )}
      </div>
      <ErrorText error={action.error} />
      {shownIssues && shownIssues.length > 0 && b.status === 'draft' && (
        <Card title="Match differences">
          <ul>
            {shownIssues.map((x, i) => (
              <li key={i} className="warning">
                Line {x.line_no}: {x.issue}
              </li>
            ))}
          </ul>
          {canAcceptVariance ? (
            <button disabled={action.busy} onClick={() => doPost(true)}>
              Accept the variance and post
            </button>
          ) : (
            <p className="muted small">A finance manager can accept the variance and post.</p>
          )}
        </Card>
      )}
      <Card>
        <dl className="facts">
          <dt>Supplier</dt>
          <dd>
            <Link to={`/suppliers/${b.supplier_id}`}>{b.supplier_name}</Link>
          </dd>
          <dt>Date</dt>
          <dd>
            {date(b.bill_date)}
            {b.due_date && <span className="muted"> · due {date(b.due_date)}</span>}
          </dd>
          {b.purchase_order_id && (
            <>
              <dt>Purchase order</dt>
              <dd>
                <Link to={`/purchase-orders/${b.purchase_order_id}`}>{b.po_number}</Link>
              </dd>
            </>
          )}
          {b.journal_id && (
            <>
              <dt>Journal</dt>
              <dd>
                <Link to={`/journals/${b.journal_id}`}>View posting</Link>
              </dd>
            </>
          )}
        </dl>
      </Card>
      {editing ? (
        <Card title="Lines">
          <LinesEditor
            lines={editing}
            setLines={setEditing}
            direction="input"
            accounts={accounts}
            taxCodes={taxCodes}
          />
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  setData(await patch<Bill>(`/finance/bills/${id}`, { lines: linesBody(editing) }));
                  setEditing(null);
                  await reload();
                })
              }
            >
              Save
            </button>
            <button onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </Card>
      ) : (
        <Card title="Lines">
          <table className="lines">
            <thead>
              <tr>
                <th>#</th>
                <th>Description</th>
                <th>PO line</th>
                <th className="num">Qty</th>
                <th className="num">Unit price</th>
                <th>VAT</th>
                <th className="num">Net</th>
                <th className="num">VAT</th>
              </tr>
            </thead>
            <tbody>
              {b.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.line_no}</td>
                  <td>{l.description}</td>
                  <td className="muted small">
                    {l.po_number
                      ? `${l.po_number}/${l.po_line_no} · PO ${money(l.po_unit_price)} · received ${num(l.po_received_qty)}`
                      : l.account_code}
                  </td>
                  <td className="num">{num(l.quantity)}</td>
                  <td className="num">{money(l.unit_price)}</td>
                  <td>{l.tax_code}</td>
                  <td className="num">{money(l.line_total)}</td>
                  <td className="num">{money(l.vat_amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Totals
            subtotal={b.subtotal}
            vat={b.vat_amount}
            total={b.total}
            currency={b.currency}
            paid={b.amount_paid}
          />
        </Card>
      )}
      {b.payments.length > 0 && (
        <Card title="Payments">
          <table className="lines">
            <tbody>
              {b.payments.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link to={`/payments/${p.payment_id}`}>
                      {p.payment_number ?? 'Draft payment'}
                    </Link>
                  </td>
                  <td>{date(p.payment_date)}</td>
                  <td>
                    <Status value={p.payment_status} />
                  </td>
                  <td className="num">{money(p.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <RecordTimeline entityType="vendor_bill" entityId={id} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Payments and receipts
// ---------------------------------------------------------------------------

interface PaymentRow {
  id: string;
  number: string | null;
  direction: 'in' | 'out';
  status: string;
  party_name: string;
  bank_code: string;
  payment_date: string;
  currency: string;
  amount: string;
  allocated: string;
  reference: string | null;
}
interface Payment extends PaymentRow {
  party_id: string;
  party_type: 'customer' | 'supplier';
  bank_name: string;
  method: string;
  fx_rate: string;
  amount_base: string;
  unallocated: string;
  journal_id: string | null;
  journal_number: string | null;
  notes: string | null;
  allocations: {
    id: string;
    invoice_id: string | null;
    bill_id: string | null;
    amount: string;
    applied: boolean;
    fx_difference: string | null;
    document_number: string | null;
    supplier_invoice_no: string | null;
    document_total: string;
    document_paid: string;
  }[];
  approval: ApprovalSummary | null;
}

export function PaymentList({ canManage }: { canManage: boolean }) {
  const [direction, setDirection] = useState('');
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState<'in' | 'out' | null>(null);
  const qs = new URLSearchParams({ ...(direction && { direction }), ...(status && { status }) });
  const { data, error } = useApi<PaymentRow[]>(`/finance/payments?${qs}`);
  return (
    <section>
      <div className="toolbar">
        <h2>Payments and receipts</h2>
        <select value={direction} onChange={(e) => setDirection(e.target.value)}>
          <option value="">In and out</option>
          <option value="in">Customer receipts</option>
          <option value="out">Supplier payments</option>
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All</option>
          {['draft', 'pending_approval', 'approved', 'posted', 'cancelled'].map((s) => (
            <option key={s} value={s}>
              {labelOf(s)}
            </option>
          ))}
        </select>
        <span className="grow" />
        {canManage && (
          <>
            <button className="primary" onClick={() => setAdding('in')}>
              Record receipt
            </button>
            <button onClick={() => setAdding('out')}>Pay supplier</button>
          </>
        )}
      </div>
      <ErrorText error={error} />
      {adding && <NewPayment direction={adding} onCancel={() => setAdding(null)} />}
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>Customer / supplier</th>
            <th>Bank</th>
            <th>Date</th>
            <th>Status</th>
            <th className="num">Amount</th>
            <th className="num">Unallocated</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((p) => (
            <tr key={p.id} className="click" onClick={() => go(`/payments/${p.id}`)}>
              <td>
                <strong>{p.number ?? 'Draft'}</strong>
                <div className="muted">{p.direction === 'in' ? 'Receipt' : 'Payment'}</div>
              </td>
              <td>
                {p.party_name}
                {p.reference && <div className="muted">{p.reference}</div>}
              </td>
              <td>{p.bank_code}</td>
              <td>{date(p.payment_date)}</td>
              <td>
                <Status value={p.status} />
              </td>
              <td className="num">
                {p.direction === 'out' && '– '}
                {money(p.amount, p.currency)}
              </td>
              <td className="num">
                {Number(p.amount) > Number(p.allocated)
                  ? money(Number(p.amount) - Number(p.allocated))
                  : ''}
              </td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={7} className="muted">
                No payments yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

interface OpenDoc {
  id: string;
  number: string | null;
  supplier_invoice_no?: string;
  total: string;
  amount_paid: string;
  currency: string;
  due_date: string | null;
  kind?: string;
}

function NewPayment({ direction, onCancel }: { direction: 'in' | 'out'; onCancel: () => void }) {
  const parties = useApi<Party[]>(direction === 'in' ? '/customers' : '/suppliers').data;
  const banks = useBanks();
  const [partyId, setPartyId] = useState('');
  const [bankId, setBankId] = useState('');
  const [amount, setAmount] = useState('');
  const [paymentDate, setPaymentDate] = useState(today());
  const [reference, setReference] = useState('');
  const [method, setMethod] = useState('bank_transfer');
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  const docs = useApi<OpenDoc[]>(
    partyId
      ? direction === 'in'
        ? `/finance/invoices?open=true&kind=invoice&customerId=${partyId}`
        : `/finance/bills?open=true&supplierId=${partyId}`
      : null,
  ).data;
  const action = useAction();
  const allocated = Object.values(alloc).reduce((s, v) => s + Number(v || 0), 0);
  return (
    <Card title={direction === 'in' ? 'Customer receipt' : 'Supplier payment'}>
      {direction === 'out' && (
        <p className="muted small">Supplier payments go for approval before they are posted.</p>
      )}
      <div className="grid">
        <Field label={direction === 'in' ? 'Customer' : 'Supplier'}>
          <select
            value={partyId}
            onChange={(e) => {
              setPartyId(e.target.value);
              setAlloc({});
            }}
          >
            <option value="">–</option>
            {parties?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.code} {p.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Bank account">
          <select value={bankId} onChange={(e) => setBankId(e.target.value)}>
            <option value="">–</option>
            {banks.map((b) => (
              <option key={b.id} value={b.id}>
                {b.code} {b.name} ({b.currency})
              </option>
            ))}
          </select>
        </Field>
        <Field label="Amount">
          <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
        </Field>
        <Field label="Date">
          <input type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} />
        </Field>
        <Field label="Method">
          <select value={method} onChange={(e) => setMethod(e.target.value)}>
            {['bank_transfer', 'cheque', 'cash', 'card'].map((m) => (
              <option key={m} value={m}>
                {labelOf(m)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Reference">
          <input value={reference} onChange={(e) => setReference(e.target.value)} />
        </Field>
      </div>
      {docs && docs.length > 0 && (
        <table className="lines">
          <thead>
            <tr>
              <th>{direction === 'in' ? 'Invoice' : 'Bill'}</th>
              <th>Due</th>
              <th className="num">Open</th>
              <th className="num">Allocate</th>
            </tr>
          </thead>
          <tbody>
            {docs.map((d) => {
              const open = (Number(d.total) - Number(d.amount_paid)).toFixed(2);
              return (
                <tr key={d.id}>
                  <td>
                    {d.number}{' '}
                    {d.supplier_invoice_no && (
                      <span className="muted">{d.supplier_invoice_no}</span>
                    )}
                  </td>
                  <td>{date(d.due_date)}</td>
                  <td className="num">{money(open, d.currency)}</td>
                  <td className="num">
                    <input
                      size={10}
                      value={alloc[d.id] ?? ''}
                      onChange={(e) => setAlloc({ ...alloc, [d.id]: e.target.value })}
                    />{' '}
                    <button onClick={() => setAlloc({ ...alloc, [d.id]: open })}>All</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="muted small">
        Allocated {money(allocated)}
        {amount &&
          Number(amount) > allocated &&
          ` · ${money(Number(amount) - allocated)} stays as an advance`}
      </p>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !partyId || !bankId || !amount}
          onClick={() =>
            action.run(async () => {
              const p = await post<{ id: string }>('/finance/payments', {
                direction,
                partyId,
                bankAccountId: bankId,
                amount,
                paymentDate,
                method,
                reference: reference || null,
                allocations: Object.entries(alloc)
                  .filter(([, v]) => Number(v) > 0)
                  .map(([docId, v]) =>
                    direction === 'in'
                      ? { invoiceId: docId, amount: v }
                      : { billId: docId, amount: v },
                  ),
              });
              go(`/payments/${p.id}`);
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

export function PaymentPage({ id, canManage }: { id: string; canManage: boolean }) {
  const { data: p, error, setData } = useApi<Payment>(`/finance/payments/${id}`);
  const action = useAction();
  if (!p) return <ErrorText error={error} />;
  const act = (path: string, body: object = {}) =>
    action.run(async () => setData(await post<Payment>(`/finance/payments/${id}/${path}`, body)));
  const canPost = p.direction === 'in' ? p.status === 'draft' : p.status === 'approved';
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/payments">← Payments and receipts</Link>
      </div>
      <div className="toolbar">
        <h2>
          {p.direction === 'in' ? 'Receipt' : 'Payment'} {p.number ?? '(draft)'}
        </h2>
        <Status value={p.status} />
        <span className="grow" />
        {canManage && p.direction === 'out' && p.status === 'draft' && (
          <button className="primary" disabled={action.busy} onClick={() => act('submit')}>
            Submit for approval
          </button>
        )}
        {canManage && p.status === 'pending_approval' && (
          <button disabled={action.busy} onClick={() => act('withdraw')}>
            Withdraw
          </button>
        )}
        {canManage && canPost && (
          <button className="primary" disabled={action.busy} onClick={() => act('post')}>
            Post {p.direction === 'in' ? 'receipt' : 'payment'}
          </button>
        )}
        {canManage && p.status !== 'cancelled' && (
          <button
            disabled={action.busy}
            onClick={() => {
              const reason = window.prompt(
                p.status === 'posted'
                  ? 'Void this posted payment? Its journal is reversed. Reason'
                  : 'Cancel this payment? Reason (optional)',
              );
              if (reason !== null) void act('cancel', { reason: reason || null });
            }}
          >
            {p.status === 'posted' ? 'Void' : 'Cancel'}
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      <Card>
        <dl className="facts">
          <dt>{p.party_type === 'customer' ? 'Customer' : 'Supplier'}</dt>
          <dd>
            <Link to={`/${p.party_type === 'customer' ? 'customers' : 'suppliers'}/${p.party_id}`}>
              {p.party_name}
            </Link>
          </dd>
          <dt>Bank</dt>
          <dd>
            {p.bank_code} {p.bank_name}
          </dd>
          <dt>Date</dt>
          <dd>{date(p.payment_date)}</dd>
          <dt>Amount</dt>
          <dd>
            {money(p.amount, p.currency)}
            {p.currency !== 'AED' && (
              <span className="muted"> · {money(p.amount_base, 'AED')}</span>
            )}
          </dd>
          <dt>Method</dt>
          <dd>
            {labelOf(p.method)}
            {p.reference && ` · ${p.reference}`}
          </dd>
          {Number(p.unallocated) > 0 && (
            <>
              <dt>Unallocated</dt>
              <dd>{money(p.unallocated)} (advance)</dd>
            </>
          )}
          {p.journal_id && (
            <>
              <dt>Journal</dt>
              <dd>
                <Link to={`/journals/${p.journal_id}`}>{p.journal_number}</Link>
              </dd>
            </>
          )}
        </dl>
      </Card>
      <ApprovalCard approval={p.approval} />
      <Card title="Allocations">
        <table className="lines">
          <tbody>
            {p.allocations.map((a) => (
              <tr key={a.id}>
                <td>
                  <Link to={a.invoice_id ? `/invoices/${a.invoice_id}` : `/bills/${a.bill_id}`}>
                    {a.document_number}
                  </Link>{' '}
                  {a.supplier_invoice_no && <span className="muted">{a.supplier_invoice_no}</span>}
                </td>
                <td className="muted">{a.applied ? 'Applied' : 'Applies when posted'}</td>
                <td className="num">{money(a.amount)}</td>
                <td className="num muted">
                  {a.fx_difference &&
                    Number(a.fx_difference) !== 0 &&
                    `FX ${money(a.fx_difference)}`}
                </td>
              </tr>
            ))}
            {!p.allocations.length && (
              <tr>
                <td className="muted">Not allocated to any document.</td>
              </tr>
            )}
          </tbody>
        </table>
        {canManage && p.status === 'posted' && Number(p.unallocated) > 0 && (
          <AllocateForm p={p} onDone={setData} />
        )}
      </Card>
    </section>
  );
}

function AllocateForm({ p, onDone }: { p: Payment; onDone: (p: Payment) => void }) {
  const docs = useApi<OpenDoc[]>(
    p.direction === 'in'
      ? `/finance/invoices?open=true&kind=invoice&customerId=${p.party_id}`
      : `/finance/bills?open=true&supplierId=${p.party_id}`,
  ).data;
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  const action = useAction();
  if (!docs?.length) return null;
  return (
    <>
      <h4>Allocate the advance</h4>
      <table className="lines">
        <tbody>
          {docs.map((d) => (
            <tr key={d.id}>
              <td>{d.number}</td>
              <td className="num">{money(Number(d.total) - Number(d.amount_paid))}</td>
              <td className="num">
                <input
                  size={10}
                  value={alloc[d.id] ?? ''}
                  onChange={(e) => setAlloc({ ...alloc, [d.id]: e.target.value })}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorText error={action.error} />
      <button
        disabled={action.busy}
        onClick={() =>
          action.run(async () =>
            onDone(
              await api<Payment>(`/finance/payments/${p.id}/allocations`, {
                method: 'PUT',
                body: JSON.stringify({
                  allocations: Object.entries(alloc)
                    .filter(([, v]) => Number(v) > 0)
                    .map(([docId, v]) =>
                      p.direction === 'in'
                        ? { invoiceId: docId, amount: v }
                        : { billId: docId, amount: v },
                    ),
                }),
              }),
            ),
          )
        }
      >
        Allocate
      </button>
    </>
  );
}

// ---------------------------------------------------------------------------
// Journals
// ---------------------------------------------------------------------------

interface JournalRow {
  id: string;
  number: string;
  journal_date: string;
  kind: string;
  status: string;
  source_type: string | null;
  source_number: string | null;
  description: string;
  reference: string | null;
  total: string;
  created_by_name: string | null;
}
interface Journal extends JournalRow {
  source_id: string | null;
  reversal_of: string | null;
  reversal_of_number: string | null;
  reversed_by: string | null;
  reversed_by_number: string | null;
  posted_by_name: string | null;
  lines: {
    line_no: number;
    account_id: string;
    account_code: string;
    account_name: string;
    debit: string;
    credit: string;
    description: string | null;
    project_code: string | null;
    wbs_code: string | null;
    tax_code: string | null;
    party_type: string | null;
  }[];
  approval: ApprovalSummary | null;
}

const SOURCE_LINK: Record<string, string> = {
  customer_invoice: '/invoices',
  vendor_bill: '/bills',
  payment: '/payments',
  manual_journal: '/journals',
  goods_receipt: '/goods-receipts',
  stock_adjustment: '/stock-adjustments',
  fixed_asset: '/assets',
};

export function JournalList({ canManage }: { canManage: boolean }) {
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const qs = new URLSearchParams({
    ...(kind && { kind }),
    ...(status && { status }),
    ...(search && { search }),
  });
  const { data, error } = useApi<JournalRow[]>(`/finance/journals?${qs}`);
  return (
    <section>
      <div className="toolbar">
        <h2>Journals</h2>
        <input placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">All kinds</option>
          {['system', 'manual', 'opening', 'reversal'].map((k) => (
            <option key={k} value={k}>
              {labelOf(k)}
            </option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All</option>
          {['draft', 'pending_approval', 'approved', 'posted', 'cancelled'].map((s) => (
            <option key={s} value={s}>
              {labelOf(s)}
            </option>
          ))}
        </select>
        <span className="grow" />
        {canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            New journal
          </button>
        )}
      </div>
      <ErrorText error={error} />
      {adding && <JournalForm onCancel={() => setAdding(false)} />}
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>Date</th>
            <th>Description</th>
            <th>Source</th>
            <th>Status</th>
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((j) => (
            <tr key={j.id} className="click" onClick={() => go(`/journals/${j.id}`)}>
              <td>
                <strong>{j.number}</strong>
                <div className="muted">{labelOf(j.kind)}</div>
              </td>
              <td>{date(j.journal_date)}</td>
              <td>{j.description}</td>
              <td>{j.source_number ?? '–'}</td>
              <td>
                <Status value={j.status} />
              </td>
              <td className="num">{money(j.total)}</td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={6} className="muted">
                No journals.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

interface JLine {
  accountId: string;
  debit: string;
  credit: string;
  description: string;
}

function JournalForm({
  journal,
  onCancel,
  onSaved,
}: {
  journal?: Journal;
  onCancel: () => void;
  onSaved?: (j: Journal) => void;
}) {
  const accounts = useAccounts();
  const [f, setF] = useState({
    journalDate: journal?.journal_date ?? today(),
    description: journal?.description ?? '',
    reference: journal?.reference ?? '',
    kind: journal?.kind === 'opening' ? 'opening' : 'manual',
  });
  const [lines, setLines] = useState<JLine[]>(
    journal?.lines.map((l) => ({
      accountId: l.account_id,
      debit: Number(l.debit) ? plain(l.debit) : '',
      credit: Number(l.credit) ? plain(l.credit) : '',
      description: l.description ?? '',
    })) ?? [
      { accountId: '', debit: '', credit: '', description: '' },
      { accountId: '', debit: '', credit: '', description: '' },
    ],
  );
  const action = useAction();
  const dr = lines.reduce((s, l) => s + Number(l.debit || 0), 0);
  const cr = lines.reduce((s, l) => s + Number(l.credit || 0), 0);
  const set = (i: number, k: keyof JLine, v: string) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  return (
    <Card title={journal ? `Edit ${journal.number}` : 'New journal'}>
      <div className="grid">
        <Field label="Date">
          <input
            type="date"
            value={f.journalDate}
            onChange={(e) => setF({ ...f, journalDate: e.target.value })}
          />
        </Field>
        <Field label="Description" wide>
          <input
            value={f.description}
            onChange={(e) => setF({ ...f, description: e.target.value })}
          />
        </Field>
        <Field label="Reference">
          <input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} />
        </Field>
        <Field label="Kind">
          <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
            <option value="manual">Manual</option>
            <option value="opening">Opening balances</option>
          </select>
        </Field>
      </div>
      <table className="lines">
        <thead>
          <tr>
            <th>Account</th>
            <th>Description</th>
            <th className="num">Debit</th>
            <th className="num">Credit</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td>
                <AccountSelect
                  accounts={accounts}
                  value={l.accountId}
                  onChange={(v) => set(i, 'accountId', v)}
                />
              </td>
              <td>
                <input
                  value={l.description}
                  onChange={(e) => set(i, 'description', e.target.value)}
                />
              </td>
              <td className="num">
                <input
                  size={10}
                  value={l.debit}
                  onChange={(e) => set(i, 'debit', e.target.value)}
                />
              </td>
              <td className="num">
                <input
                  size={10}
                  value={l.credit}
                  onChange={(e) => set(i, 'credit', e.target.value)}
                />
              </td>
              <td>
                <button onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</button>
              </td>
            </tr>
          ))}
          <tr>
            <td colSpan={2}>
              <button
                onClick={() =>
                  setLines([...lines, { accountId: '', debit: '', credit: '', description: '' }])
                }
              >
                Add line
              </button>
            </td>
            <td className="num">
              <strong>{money(dr)}</strong>
            </td>
            <td className="num">
              <strong>{money(cr)}</strong>
            </td>
            <td className={Math.abs(dr - cr) > 0.001 ? 'warning' : 'muted'}>
              {Math.abs(dr - cr) > 0.001 ? `Difference ${money(dr - cr)}` : 'Balanced'}
            </td>
          </tr>
        </tbody>
      </table>
      <p className="muted small">
        Customer and supplier balance accounts need the party; post those through invoices, bills
        and payments instead.
      </p>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.description}
          onClick={() =>
            action.run(async () => {
              const body = {
                journalDate: f.journalDate,
                description: f.description,
                reference: f.reference || null,
                kind: f.kind,
                lines: lines
                  .filter((l) => l.accountId)
                  .map((l) => ({
                    accountId: l.accountId,
                    debit: l.debit || null,
                    credit: l.credit || null,
                    description: l.description || null,
                  })),
              };
              if (journal) onSaved?.(await patch<Journal>(`/finance/journals/${journal.id}`, body));
              else go(`/journals/${(await post<{ id: string }>('/finance/journals', body)).id}`);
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

export function JournalPage({ id, canManage }: { id: string; canManage: boolean }) {
  const { data: j, error, setData } = useApi<Journal>(`/finance/journals/${id}`);
  const [editing, setEditing] = useState(false);
  const action = useAction();
  if (!j) return <ErrorText error={error} />;
  const manual = j.kind === 'manual' || j.kind === 'opening';
  const act = (path: string, body: object = {}) =>
    action.run(async () => setData(await post<Journal>(`/finance/journals/${id}/${path}`, body)));
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/journals">← Journals</Link>
      </div>
      <div className="toolbar">
        <h2>
          {j.number} <span className="muted">{j.description}</span>
        </h2>
        <Status value={j.status} />
        <span className="grow" />
        {canManage && manual && j.status === 'draft' && (
          <>
            <button className="primary" disabled={action.busy} onClick={() => act('submit')}>
              Submit for approval
            </button>
            <button onClick={() => setEditing(true)}>Edit</button>
            <button disabled={action.busy} onClick={() => act('cancel')}>
              Cancel
            </button>
          </>
        )}
        {canManage && j.status === 'pending_approval' && (
          <button disabled={action.busy} onClick={() => act('withdraw')}>
            Withdraw
          </button>
        )}
        {canManage && manual && j.status === 'approved' && (
          <button className="primary" disabled={action.busy} onClick={() => act('post')}>
            Post
          </button>
        )}
        {canManage && manual && j.status === 'posted' && !j.reversed_by && (
          <button
            disabled={action.busy}
            onClick={() => {
              const reason = window.prompt('Reverse this journal? Reason');
              if (reason !== null)
                void action.run(async () => {
                  const r = await post<Journal>(`/finance/journals/${id}/reverse`, {
                    reason: reason || null,
                  });
                  go(`/journals/${r.id}`);
                });
            }}
          >
            Reverse
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      {editing ? (
        <JournalForm
          journal={j}
          onCancel={() => setEditing(false)}
          onSaved={(n) => {
            setData(n);
            setEditing(false);
          }}
        />
      ) : (
        <>
          <Card>
            <dl className="facts">
              <dt>Date</dt>
              <dd>{date(j.journal_date)}</dd>
              <dt>Kind</dt>
              <dd>{labelOf(j.kind)}</dd>
              {j.source_number && (
                <>
                  <dt>Source</dt>
                  <dd>
                    {j.source_type && SOURCE_LINK[j.source_type] && j.source_id ? (
                      <Link to={`${SOURCE_LINK[j.source_type]}/${j.source_id}`}>
                        {j.source_number}
                      </Link>
                    ) : (
                      j.source_number
                    )}
                  </dd>
                </>
              )}
              {j.reference && (
                <>
                  <dt>Reference</dt>
                  <dd>{j.reference}</dd>
                </>
              )}
              {j.reversal_of && (
                <>
                  <dt>Reverses</dt>
                  <dd>
                    <Link to={`/journals/${j.reversal_of}`}>{j.reversal_of_number}</Link>
                  </dd>
                </>
              )}
              {j.reversed_by && (
                <>
                  <dt>Reversed by</dt>
                  <dd>
                    <Link to={`/journals/${j.reversed_by}`}>{j.reversed_by_number}</Link>
                  </dd>
                </>
              )}
              {j.posted_by_name && (
                <>
                  <dt>Posted by</dt>
                  <dd>{j.posted_by_name}</dd>
                </>
              )}
            </dl>
          </Card>
          <ApprovalCard approval={j.approval} />
          <Card title="Lines">
            <table className="lines">
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Description</th>
                  <th>Tags</th>
                  <th className="num">Debit</th>
                  <th className="num">Credit</th>
                </tr>
              </thead>
              <tbody>
                {j.lines.map((l) => (
                  <tr key={l.line_no}>
                    <td>
                      {l.account_code} <span className="muted">{l.account_name}</span>
                    </td>
                    <td>{l.description}</td>
                    <td className="muted small">
                      {[l.project_code, l.wbs_code, l.tax_code].filter(Boolean).join(' · ')}
                    </td>
                    <td className="num">{Number(l.debit) ? money(l.debit) : ''}</td>
                    <td className="num">{Number(l.credit) ? money(l.credit) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Banking
// ---------------------------------------------------------------------------

interface Reconciliation {
  summary: {
    book_balance: string;
    statement_movements: string;
    last_statement_date: string | null;
    last_closing_balance: string | null;
    unreconciled_entries: string;
    unreconciled_entry_count: number;
    unmatched_lines: string;
    unmatched_line_count: number;
  };
  lines: {
    id: string;
    line_date: string;
    description: string;
    reference: string | null;
    amount: string;
    status: string;
  }[];
  entries: {
    id: string;
    posting_date: string;
    description: string | null;
    journal_number: string;
    source_number: string | null;
    reference: string | null;
    amount: string;
  }[];
}

export function BankingPage({ id, canManage }: { id?: string; canManage: boolean }) {
  const banks = useBanks();
  const bankId = id ?? banks[0]?.id;
  const bank = banks.find((b) => b.id === bankId);
  return (
    <section>
      <div className="toolbar">
        <h2>Bank reconciliation</h2>
        <select value={bankId ?? ''} onChange={(e) => go(`/banking/${e.target.value}`)}>
          {banks.map((b) => (
            <option key={b.id} value={b.id}>
              {b.code} {b.name}
            </option>
          ))}
        </select>
      </div>
      {!banks.length && (
        <p className="muted">No bank accounts yet. Add one under Finance settings.</p>
      )}
      {bank && <Reconcile key={bank.id} bank={bank} canManage={canManage} />}
    </section>
  );
}

function Reconcile({ bank, canManage }: { bank: BankAccount; canManage: boolean }) {
  const {
    data: r,
    error,
    reload,
  } = useApi<Reconciliation>(`/finance/bank-accounts/${bank.id}/reconciliation`);
  const accounts = useAccounts();
  const [csv, setCsv] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [entries, setEntries] = useState<string[]>([]);
  const [bookAccount, setBookAccount] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const action = useAction();
  const run = (fn: () => Promise<unknown>) =>
    action.run(async () => {
      await fn();
      setPicked(null);
      setEntries([]);
      await reload();
    });
  if (!r) return <ErrorText error={error} />;
  const line = r.lines.find((l) => l.id === picked);
  const chosen = r.entries
    .filter((e) => entries.includes(e.id))
    .reduce((s, e) => s + Number(e.amount), 0);
  return (
    <>
      <Card title="Position">
        <dl className="facts">
          <dt>Book balance</dt>
          <dd>{money(r.summary.book_balance, bank.currency)}</dd>
          <dt>Last statement</dt>
          <dd>
            {date(r.summary.last_statement_date)}
            {r.summary.last_closing_balance &&
              ` · closing ${money(r.summary.last_closing_balance)}`}
          </dd>
          <dt>Book entries not on a statement</dt>
          <dd>
            {r.summary.unreconciled_entry_count} · {money(r.summary.unreconciled_entries)}
          </dd>
          <dt>Statement lines to match</dt>
          <dd>
            {r.summary.unmatched_line_count} · {money(r.summary.unmatched_lines)}
          </dd>
        </dl>
      </Card>
      <ErrorText error={action.error} />
      {message && <p className="muted">{message}</p>}
      {canManage && (
        <Card title="Import a statement">
          <p className="muted small">
            Paste the CSV exported from online banking: a header row with Date, Description,
            Reference (optional) and Amount (negative for money out), or separate Debit and Credit
            columns. Lines are matched automatically by amount, date (±7 days) and reference.
          </p>
          <textarea
            rows={5}
            value={csv}
            onChange={(e) => setCsv(e.target.value)}
            placeholder="Date,Description,Reference,Amount"
          />
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy || !csv.trim()}
              onClick={() =>
                run(async () => {
                  const s = await post<{ lines: number; matched: number }>(
                    `/finance/bank-accounts/${bank.id}/statements`,
                    { csv },
                  );
                  setCsv('');
                  setMessage(`Imported ${s.lines} lines, ${s.matched} matched automatically.`);
                })
              }
            >
              Import
            </button>
            <button
              disabled={action.busy}
              onClick={() =>
                run(async () => {
                  const m = await post<{ matched: number }>(
                    `/finance/bank-accounts/${bank.id}/auto-match`,
                  );
                  setMessage(`${m.matched} more lines matched.`);
                })
              }
            >
              Auto-match again
            </button>
          </div>
        </Card>
      )}
      <Card title="Statement lines to match">
        <table className="lines">
          <thead>
            <tr>
              <th>Date</th>
              <th>Description</th>
              <th>Reference</th>
              <th className="num">Amount</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {r.lines.map((l) => (
              <tr key={l.id} className={picked === l.id ? 'active' : ''}>
                <td>{date(l.line_date)}</td>
                <td>{l.description}</td>
                <td>{l.reference ?? ''}</td>
                <td className="num">{money(l.amount)}</td>
                <td>
                  {canManage && (
                    <>
                      <button onClick={() => setPicked(picked === l.id ? null : l.id)}>
                        {picked === l.id ? 'Close' : 'Match'}
                      </button>{' '}
                      <button
                        disabled={action.busy}
                        onClick={() => run(() => post(`/finance/statement-lines/${l.id}/ignore`))}
                      >
                        Ignore
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
            {!r.lines.length && (
              <tr>
                <td colSpan={5} className="muted">
                  Everything on the statements is matched.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
      {line && (
        <Card title={`Match ${money(line.amount)} on ${date(line.line_date)}`}>
          <p className="muted small">
            Tick the book entries that make up this line, or book it straight to an account (bank
            charges, interest).
          </p>
          <table className="lines">
            <tbody>
              {r.entries.map((e) => (
                <tr key={e.id}>
                  <td>
                    <input
                      type="checkbox"
                      checked={entries.includes(e.id)}
                      onChange={(ev) =>
                        setEntries(
                          ev.target.checked
                            ? [...entries, e.id]
                            : entries.filter((x) => x !== e.id),
                        )
                      }
                    />
                  </td>
                  <td>{date(e.posting_date)}</td>
                  <td>
                    {e.source_number ?? e.journal_number}{' '}
                    <span className="muted">{e.description}</span>
                  </td>
                  <td className="num">{money(e.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="buttons">
            <button
              className="primary"
              disabled={
                action.busy || !entries.length || Math.abs(chosen - Number(line.amount)) > 0.001
              }
              onClick={() =>
                run(() => post(`/finance/statement-lines/${line.id}/match`, { entryIds: entries }))
              }
            >
              Match {money(chosen)}
            </button>
            <span className="grow" />
            <AccountSelect
              accounts={accounts}
              value={bookAccount}
              onChange={setBookAccount}
              filter={(a) => a.subtype !== 'bank'}
            />
            <button
              disabled={action.busy || !bookAccount}
              onClick={() =>
                run(() =>
                  post(`/finance/statement-lines/${line.id}/book`, { accountId: bookAccount }),
                )
              }
            >
              Book to account
            </button>
          </div>
        </Card>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Fixed assets
// ---------------------------------------------------------------------------

interface Asset {
  id: string;
  number: string;
  name: string;
  category: string;
  status: string;
  acquisition_date: string;
  in_service_date: string | null;
  cost: string;
  salvage_value: string;
  useful_life_months: number;
  accumulated_depreciation: string;
  depreciated_through: string | null;
  net_book_value: string;
  monthly: string;
  asset_account_code?: string;
  serial_no: string | null;
  location: string | null;
  disposed_at: string | null;
  disposal_proceeds: string | null;
  history?: { period_end: string; amount: string; journal_number: string | null }[];
}

export function AssetsPage({ canManage }: { canManage: boolean }) {
  const { data, error, reload } = useApi<Asset[]>('/finance/assets');
  const runs = useApi<
    {
      id: string;
      period_end: string;
      total: string;
      asset_count: number;
      journal_number: string | null;
    }[]
  >('/finance/assets/depreciation-runs');
  const [adding, setAdding] = useState(false);
  const [periodEnd, setPeriodEnd] = useState(() => {
    const d = new Date();
    return new Date(Date.UTC(d.getFullYear(), d.getMonth() + 1, 0)).toISOString().slice(0, 10);
  });
  const action = useAction();
  return (
    <section>
      <div className="toolbar">
        <h2>Fixed assets</h2>
        <span className="grow" />
        {canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            New asset
          </button>
        )}
      </div>
      <ErrorText error={error ?? action.error} />
      {adding && (
        <AssetForm
          onDone={async () => {
            setAdding(false);
            await reload();
          }}
        />
      )}
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>Asset</th>
            <th>In service</th>
            <th>Status</th>
            <th className="num">Cost</th>
            <th className="num">Depreciation</th>
            <th className="num">Book value</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((a) => (
            <tr key={a.id} className="click" onClick={() => go(`/assets/${a.id}`)}>
              <td>
                <strong>{a.number}</strong>
              </td>
              <td>
                {a.name}
                <div className="muted">{a.category}</div>
              </td>
              <td>{date(a.in_service_date ?? a.acquisition_date)}</td>
              <td>
                <Status value={a.status} />
              </td>
              <td className="num">{money(a.cost)}</td>
              <td className="num">{money(a.accumulated_depreciation)}</td>
              <td className="num">{money(a.net_book_value)}</td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={7} className="muted">
                No assets registered.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <Card title="Monthly depreciation">
        <p className="muted small">
          Straight line, monthly. Run it once per month end; each run posts one journal.
        </p>
        {canManage && (
          <div className="buttons">
            <Field label="Month ending">
              <input type="date" value={periodEnd} onChange={(e) => setPeriodEnd(e.target.value)} />
            </Field>
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  await post('/finance/assets/depreciation-runs', { periodEnd });
                  await reload();
                  await runs.reload();
                })
              }
            >
              Run depreciation
            </button>
          </div>
        )}
        <table className="lines">
          <tbody>
            {runs.data?.map((r) => (
              <tr key={r.id}>
                <td>{date(r.period_end)}</td>
                <td>{r.asset_count} assets</td>
                <td>{r.journal_number}</td>
                <td className="num">{money(r.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}

function AssetForm({ onDone }: { onDone: () => void }) {
  const accounts = useAccounts();
  const [f, setF] = useState({
    name: '',
    category: '',
    acquisitionDate: today(),
    cost: '',
    salvageValue: '',
    usefulLifeMonths: '36',
    assetAccountId: '',
    serialNo: '',
    location: '',
  });
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title="New fixed asset">
      <div className="grid">
        <Field label="Name" wide>
          <input value={f.name} onChange={set('name')} />
        </Field>
        <Field label="Category">
          <input value={f.category} onChange={set('category')} placeholder="IT, vehicles, plant…" />
        </Field>
        <Field label="Asset account">
          <AccountSelect
            accounts={accounts}
            value={f.assetAccountId}
            onChange={(v) => setF({ ...f, assetAccountId: v })}
            filter={(a) => a.subtype === 'fixed_asset'}
          />
        </Field>
        <Field label="Acquired">
          <input type="date" value={f.acquisitionDate} onChange={set('acquisitionDate')} />
        </Field>
        <Field label="Cost (AED)">
          <input value={f.cost} onChange={set('cost')} />
        </Field>
        <Field label="Residual value">
          <input value={f.salvageValue} onChange={set('salvageValue')} />
        </Field>
        <Field label="Useful life (months)">
          <input value={f.usefulLifeMonths} onChange={set('usefulLifeMonths')} />
        </Field>
        <Field label="Serial no.">
          <input value={f.serialNo} onChange={set('serialNo')} />
        </Field>
        <Field label="Location">
          <input value={f.location} onChange={set('location')} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy}
          onClick={() =>
            action.run(async () => {
              await post('/finance/assets', {
                name: f.name,
                category: f.category,
                acquisitionDate: f.acquisitionDate,
                cost: f.cost,
                ...(f.salvageValue && { salvageValue: f.salvageValue }),
                usefulLifeMonths: Number(f.usefulLifeMonths),
                assetAccountId: f.assetAccountId,
                serialNo: f.serialNo || null,
                location: f.location || null,
              });
              onDone();
            })
          }
        >
          Save
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </Card>
  );
}

export function AssetPage({ id, canManage }: { id: string; canManage: boolean }) {
  const { data: a, error, setData, reload } = useApi<Asset>(`/finance/assets/${id}`);
  const accounts = useAccounts();
  const [offset, setOffset] = useState('');
  const [disposal, setDisposal] = useState({ date: today(), proceeds: '', accountId: '' });
  const action = useAction();
  if (!a) return <ErrorText error={error} />;
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/assets">← Fixed assets</Link>
      </div>
      <div className="toolbar">
        <h2>
          {a.number} <span className="muted">{a.name}</span>
        </h2>
        <Status value={a.status} />
      </div>
      <ErrorText error={action.error} />
      <Card>
        <dl className="facts">
          <dt>Category</dt>
          <dd>{a.category}</dd>
          <dt>Acquired</dt>
          <dd>{date(a.acquisition_date)}</dd>
          <dt>Cost</dt>
          <dd>{money(a.cost, 'AED')}</dd>
          <dt>Residual value</dt>
          <dd>{money(a.salvage_value)}</dd>
          <dt>Useful life</dt>
          <dd>
            {a.useful_life_months} months · {money(a.monthly)} a month
          </dd>
          <dt>Depreciation to date</dt>
          <dd>
            {money(a.accumulated_depreciation)}
            {a.depreciated_through && (
              <span className="muted"> through {date(a.depreciated_through)}</span>
            )}
          </dd>
          <dt>Book value</dt>
          <dd>{money(a.net_book_value)}</dd>
          {a.serial_no && (
            <>
              <dt>Serial</dt>
              <dd>{a.serial_no}</dd>
            </>
          )}
          {a.disposed_at && (
            <>
              <dt>Disposed</dt>
              <dd>
                {date(a.disposed_at)} for {money(a.disposal_proceeds)}
              </dd>
            </>
          )}
        </dl>
      </Card>
      {canManage && a.status === 'draft' && (
        <Card title="Put in service">
          <p className="muted small">
            Choose the account the cost comes from (for example the bank, or opening balance equity
            for assets bought before go-live). Leave it empty if the asset was already posted
            through a supplier bill to its asset account.
          </p>
          <div className="buttons">
            <AccountSelect accounts={accounts} value={offset} onChange={setOffset} />
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () =>
                  setData(
                    await post<Asset>(`/finance/assets/${id}/activate`, {
                      offsetAccountId: offset || null,
                    }),
                  ),
                )
              }
            >
              Activate
            </button>
          </div>
        </Card>
      )}
      {canManage && a.status === 'active' && (
        <Card title="Dispose or sell">
          <div className="grid">
            <Field label="Date">
              <input
                type="date"
                value={disposal.date}
                onChange={(e) => setDisposal({ ...disposal, date: e.target.value })}
              />
            </Field>
            <Field label="Proceeds (AED, ex VAT)">
              <input
                value={disposal.proceeds}
                onChange={(e) => setDisposal({ ...disposal, proceeds: e.target.value })}
              />
            </Field>
            <Field label="Proceeds received in">
              <AccountSelect
                accounts={accounts}
                value={disposal.accountId}
                onChange={(v) => setDisposal({ ...disposal, accountId: v })}
              />
            </Field>
          </div>
          <button
            disabled={action.busy}
            onClick={() => {
              if (!window.confirm('Dispose of this asset? The gain or loss is posted.')) return;
              void action.run(async () => {
                setData(
                  await post<Asset>(`/finance/assets/${id}/dispose`, {
                    date: disposal.date,
                    proceeds: disposal.proceeds || null,
                    proceedsAccountId: disposal.accountId || null,
                  }),
                );
                await reload();
              });
            }}
          >
            Dispose
          </button>
        </Card>
      )}
      {a.history && a.history.length > 0 && (
        <Card title="Depreciation history">
          <table className="lines">
            <tbody>
              {a.history.map((h) => (
                <tr key={h.period_end}>
                  <td>{date(h.period_end)}</td>
                  <td>{h.journal_number}</td>
                  <td className="num">{money(h.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// VAT
// ---------------------------------------------------------------------------

interface VatReturn {
  id: string;
  period_start: string;
  period_end: string;
  status: string;
  output_vat: string;
  input_vat: string;
  net_vat: string;
  filing_reference: string | null;
  filed_at: string | null;
  journal_number: string | null;
  boxes?: { box: string; label: string; amount: string; vat: string }[];
}

export function VatPage({ canManage }: { canManage: boolean }) {
  const list = useApi<VatReturn[]>('/finance/vat-returns');
  const [selected, setSelected] = useState<string | null>(null);
  const [period, setPeriod] = useState(() => {
    const d = new Date();
    const q = Math.floor(d.getMonth() / 3);
    const start = new Date(Date.UTC(d.getFullYear(), q * 3, 1));
    const end = new Date(Date.UTC(d.getFullYear(), q * 3 + 3, 0));
    return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
  });
  const action = useAction();
  return (
    <section>
      <div className="toolbar">
        <h2>VAT returns</h2>
      </div>
      <ErrorText error={list.error ?? action.error} />
      {canManage && (
        <Card title="Prepare a return">
          <div className="buttons">
            <Field label="From">
              <input
                type="date"
                value={period.start}
                onChange={(e) => setPeriod({ ...period, start: e.target.value })}
              />
            </Field>
            <Field label="To">
              <input
                type="date"
                value={period.end}
                onChange={(e) => setPeriod({ ...period, end: e.target.value })}
              />
            </Field>
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  const v = await post<VatReturn>('/finance/vat-returns', {
                    periodStart: period.start,
                    periodEnd: period.end,
                  });
                  await list.reload();
                  setSelected(v.id);
                })
              }
            >
              Create draft return
            </button>
          </div>
        </Card>
      )}
      <table>
        <thead>
          <tr>
            <th>Period</th>
            <th>Status</th>
            <th className="num">Output VAT</th>
            <th className="num">Input VAT</th>
            <th className="num">Payable / (refund)</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((v) => (
            <tr key={v.id} className="click" onClick={() => setSelected(v.id)}>
              <td>
                {date(v.period_start)} – {date(v.period_end)}
              </td>
              <td>
                <Status value={v.status} />
                {v.filing_reference && <div className="muted small">{v.filing_reference}</div>}
              </td>
              <td className="num">{money(v.output_vat)}</td>
              <td className="num">{money(v.input_vat)}</td>
              <td className="num">{money(v.net_vat)}</td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={5} className="muted">
                No returns yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {selected && (
        <VatReturnCard
          key={selected}
          id={selected}
          canManage={canManage}
          onChanged={list.reload}
          onClose={() => setSelected(null)}
        />
      )}
    </section>
  );
}

function VatReturnCard({
  id,
  canManage,
  onChanged,
  onClose,
}: {
  id: string;
  canManage: boolean;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const {
    data: v,
    error,
    setData,
  } = useApi<VatReturn & { live: boolean }>(`/finance/vat-returns/${id}`);
  const [ref, setRef] = useState('');
  const action = useAction();
  if (!v) return <ErrorText error={error} />;
  return (
    <Card
      title={`VAT 201 · ${date(v.period_start)} – ${date(v.period_end)}`}
      actions={<button onClick={onClose}>Close</button>}
    >
      {v.live && (
        <p className="muted small">
          Draft: figures are recomputed from the ledger each time you open it.
        </p>
      )}
      <table className="lines">
        <thead>
          <tr>
            <th>Box</th>
            <th>Description</th>
            <th className="num">Amount (AED)</th>
            <th className="num">VAT (AED)</th>
          </tr>
        </thead>
        <tbody>
          {v.boxes?.map((b) => (
            <tr key={b.box} className={['8', '11', '14'].includes(b.box) ? 'section-row' : ''}>
              <td>{b.box}</td>
              <td>{b.label}</td>
              <td className="num">{['12', '13', '14'].includes(b.box) ? '' : money(b.amount)}</td>
              <td className="num">{money(b.vat)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorText error={action.error} />
      {canManage && v.status === 'draft' && (
        <div className="buttons">
          <input
            placeholder="FTA filing reference"
            value={ref}
            onChange={(e) => setRef(e.target.value)}
          />
          <button
            className="primary"
            disabled={action.busy}
            onClick={() => {
              if (
                !window.confirm(
                  'Mark as filed? The figures are frozen, the settlement is posted, and no more VAT can be posted into this period.',
                )
              )
                return;
              void action.run(async () => {
                setData(
                  await post(`/finance/vat-returns/${id}/file`, { filingReference: ref || null }),
                );
                await onChanged();
              });
            }}
          >
            Mark as filed
          </button>
          <button
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                await api(`/finance/vat-returns/${id}`, { method: 'DELETE' });
                await onChanged();
                onClose();
              })
            }
          >
            Delete draft
          </button>
        </div>
      )}
      {v.journal_number && <p className="muted small">Settlement journal {v.journal_number}.</p>}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

type ReportTab = 'pl' | 'bs' | 'tb' | 'ar' | 'ap';
interface Section {
  key: string;
  label: string;
  accounts: { code: string; name: string; amount: string }[];
  total: string;
}

export function ReportsPage() {
  const [tab, setTab] = useState<ReportTab>('pl');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const projects = useApi<{ id: string; code: string; name: string }[]>('/projects').data;
  const [projectId, setProjectId] = useState('');
  const qs = new URLSearchParams({
    ...(tab === 'pl' && from && { from }),
    ...(to && (tab === 'pl' ? { to } : { asOf: to })),
    ...(tab === 'pl' && projectId && { projectId }),
  });
  const path = {
    pl: '/finance/reports/profit-and-loss',
    bs: '/finance/reports/balance-sheet',
    tb: '/finance/reports/trial-balance',
    ar: '/finance/reports/aging/ar',
    ap: '/finance/reports/aging/ap',
  }[tab];
  const { data, error } = useApi<Record<string, unknown>>(`${path}?${qs}`);
  return (
    <section>
      <div className="toolbar">
        <h2>Reports</h2>
        {(
          [
            ['pl', 'Profit and loss'],
            ['bs', 'Balance sheet'],
            ['tb', 'Trial balance'],
            ['ar', 'Receivables ageing'],
            ['ap', 'Payables ageing'],
          ] as [ReportTab, string][]
        ).map(([k, l]) => (
          <button key={k} className={tab === k ? 'primary' : ''} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>
      <div className="toolbar">
        {tab === 'pl' && (
          <Field label="From">
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
        )}
        <Field label={tab === 'pl' ? 'To' : 'As of'}>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        {tab === 'pl' && projects && (
          <Field label="Project">
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">Whole company</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} {p.name}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      <ErrorText error={error} />
      {data && tab === 'pl' && <ProfitAndLoss r={data as never} />}
      {data && tab === 'bs' && <BalanceSheet r={data as never} />}
      {data && tab === 'tb' && <TrialBalance r={data as never} />}
      {data && (tab === 'ar' || tab === 'ap') && <Aging r={data as never} kind={tab} />}
    </section>
  );
}

function SectionRows({ s, sign = 1 }: { s: Section; sign?: number }) {
  return (
    <>
      <tr className="section-row">
        <td colSpan={2}>{s.label}</td>
        <td className="num">{money(Number(s.total) * sign)}</td>
      </tr>
      {s.accounts.map((a) => (
        <tr key={`${s.key}-${a.code}-${a.name}`}>
          <td className="muted">{a.code}</td>
          <td>{a.name}</td>
          <td className="num">{money(a.amount)}</td>
        </tr>
      ))}
    </>
  );
}

function ProfitAndLoss({
  r,
}: {
  r: {
    from: string;
    to: string;
    sections: Section[];
    gross_profit: string;
    gross_margin_pct: string | null;
    net_profit: string;
  };
}) {
  const [rev, cos, opex, other] = r.sections;
  return (
    <Card title={`Profit and loss · ${date(r.from)} – ${date(r.to)}`}>
      <table className="lines">
        <tbody>
          <SectionRows s={rev} />
          <SectionRows s={cos} />
          <tr>
            <td colSpan={2}>
              <strong>Gross profit</strong>{' '}
              {r.gross_margin_pct && <span className="muted">{r.gross_margin_pct}%</span>}
            </td>
            <td className="num">
              <strong>{money(r.gross_profit)}</strong>
            </td>
          </tr>
          <SectionRows s={opex} />
          {other.accounts.length > 0 && <SectionRows s={other} />}
          <tr>
            <td colSpan={2}>
              <strong>Net profit</strong>
            </td>
            <td className="num">
              <strong>{money(r.net_profit)}</strong>
            </td>
          </tr>
        </tbody>
      </table>
    </Card>
  );
}

function BalanceSheet({
  r,
}: {
  r: {
    as_of: string;
    assets: Section[];
    liabilities: Section[];
    equity: Section[];
    total_assets: string;
    total_liabilities: string;
    total_equity: string;
    balanced: boolean;
  };
}) {
  return (
    <Card title={`Balance sheet as of ${date(r.as_of)}`}>
      {!r.balanced && (
        <p className="error">The balance sheet does not balance. Check the trial balance.</p>
      )}
      <table className="lines">
        <tbody>
          {r.assets.map((s) => (
            <SectionRows key={s.key} s={s} />
          ))}
          <tr>
            <td colSpan={2}>
              <strong>Total assets</strong>
            </td>
            <td className="num">
              <strong>{money(r.total_assets)}</strong>
            </td>
          </tr>
          {r.liabilities.map((s) => (
            <SectionRows key={s.key} s={s} />
          ))}
          <tr>
            <td colSpan={2}>
              <strong>Total liabilities</strong>
            </td>
            <td className="num">
              <strong>{money(r.total_liabilities)}</strong>
            </td>
          </tr>
          {r.equity.map((s) => (
            <SectionRows key={s.key} s={s} />
          ))}
          <tr>
            <td colSpan={2}>
              <strong>Total equity</strong>
            </td>
            <td className="num">
              <strong>{money(r.total_equity)}</strong>
            </td>
          </tr>
        </tbody>
      </table>
    </Card>
  );
}

function TrialBalance({
  r,
}: {
  r: {
    as_of: string;
    rows: {
      account_id: string | null;
      code: string;
      name: string;
      debit: string;
      credit: string;
    }[];
    total_debit: string;
    total_credit: string;
    balanced: boolean;
  };
}) {
  const [account, setAccount] = useState<string | null>(null);
  return (
    <>
      <Card title={`Trial balance as of ${date(r.as_of)}`}>
        <table className="lines">
          <thead>
            <tr>
              <th>Account</th>
              <th />
              <th className="num">Debit</th>
              <th className="num">Credit</th>
            </tr>
          </thead>
          <tbody>
            {r.rows.map((x) => (
              <tr
                key={x.code + x.name}
                className={x.account_id ? 'click' : ''}
                onClick={() => x.account_id && setAccount(x.account_id)}
              >
                <td>{x.code}</td>
                <td>{x.name}</td>
                <td className="num">{Number(x.debit) ? money(x.debit) : ''}</td>
                <td className="num">{Number(x.credit) ? money(x.credit) : ''}</td>
              </tr>
            ))}
            <tr className="section-row">
              <td colSpan={2}>{r.balanced ? 'Balanced' : 'Not balanced'}</td>
              <td className="num">{money(r.total_debit)}</td>
              <td className="num">{money(r.total_credit)}</td>
            </tr>
          </tbody>
        </table>
      </Card>
      {account && <AccountLedger id={account} onClose={() => setAccount(null)} />}
    </>
  );
}

function AccountLedger({ id, onClose }: { id: string; onClose: () => void }) {
  const { data, error } = useApi<{
    account: { code: string; name: string };
    from: string;
    to: string;
    opening_balance: string;
    closing_balance: string;
    entries: {
      id: string;
      posting_date: string;
      journal_id: string;
      journal_number: string;
      source_number: string | null;
      description: string | null;
      party_name: string | null;
      project_code: string | null;
      debit: string;
      credit: string;
      balance: string;
    }[];
  }>(`/finance/reports/ledger/${id}`);
  if (!data) return <ErrorText error={error} />;
  return (
    <Card
      title={`${data.account.code} ${data.account.name}`}
      actions={<button onClick={onClose}>Close</button>}
    >
      <p className="muted small">
        {date(data.from)} – {date(data.to)} · opening {money(data.opening_balance)} · closing{' '}
        {money(data.closing_balance)}
      </p>
      <div className="scroll">
        <table className="lines">
          <thead>
            <tr>
              <th>Date</th>
              <th>Journal</th>
              <th>Description</th>
              <th className="num">Debit</th>
              <th className="num">Credit</th>
              <th className="num">Balance</th>
            </tr>
          </thead>
          <tbody>
            {data.entries.map((e) => (
              <tr key={e.id}>
                <td>{date(e.posting_date)}</td>
                <td>
                  <Link to={`/journals/${e.journal_id}`}>{e.journal_number}</Link>
                  {e.source_number && <div className="muted small">{e.source_number}</div>}
                </td>
                <td>
                  {e.description}
                  {(e.party_name || e.project_code) && (
                    <div className="muted small">
                      {[e.party_name, e.project_code].filter(Boolean).join(' · ')}
                    </div>
                  )}
                </td>
                <td className="num">{Number(e.debit) ? money(e.debit) : ''}</td>
                <td className="num">{Number(e.credit) ? money(e.credit) : ''}</td>
                <td className="num">{money(e.balance)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Aging({
  r,
  kind,
}: {
  kind: 'ar' | 'ap';
  r: {
    as_of: string;
    parties: Record<string, string>[];
    totals: Record<string, string>;
    items: {
      id: string;
      number: string | null;
      party_name: string;
      date: string;
      due_date: string | null;
      open_base: string;
      days_overdue: number;
    }[];
  };
}) {
  const cols = ['current', '1_30', '31_60', '61_90', 'over_90'];
  const label = (c: string) =>
    c === 'current' ? 'Not due' : c === 'over_90' ? '90+' : c.replace('_', '–');
  return (
    <>
      <Card
        title={`${kind === 'ar' ? 'Receivables' : 'Payables'} ageing as of ${date(r.as_of)} (AED)`}
      >
        <table className="lines">
          <thead>
            <tr>
              <th>{kind === 'ar' ? 'Customer' : 'Supplier'}</th>
              {cols.map((c) => (
                <th key={c} className="num">
                  {label(c)}
                </th>
              ))}
              <th className="num" title="Received and not yet applied to an invoice">
                Advances
              </th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {r.parties.map((p) => (
              <tr key={p.party_id}>
                <td>{p.party_name}</td>
                {cols.map((c) => (
                  <td key={c} className="num">
                    {Number(p[c]) ? money(p[c]) : ''}
                  </td>
                ))}
                <td className="num">{p.unapplied ? money(p.unapplied) : ''}</td>
                <td className="num">
                  <strong>{money(p.total)}</strong>
                </td>
              </tr>
            ))}
            <tr className="section-row">
              <td>Total</td>
              {cols.map((c) => (
                <td key={c} className="num">
                  {money(r.totals[c])}
                </td>
              ))}
              <td className="num">{money(r.totals.unapplied)}</td>
              <td className="num">{money(r.totals.total)}</td>
            </tr>
          </tbody>
        </table>
      </Card>
      <Card title="Open documents">
        <table className="lines">
          <tbody>
            {r.items.map((i) => (
              <tr
                key={i.id}
                className="click"
                onClick={() => go(`/${kind === 'ar' ? 'invoices' : 'bills'}/${i.id}`)}
              >
                <td>{i.number}</td>
                <td>{i.party_name}</td>
                <td>{date(i.due_date)}</td>
                <td className={i.days_overdue > 0 ? 'warning' : 'muted'}>
                  {i.days_overdue > 0 ? `${i.days_overdue} days overdue` : 'Not due'}
                </td>
                <td className="num">{money(i.open_base)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export function FinanceSettings({ canManage }: { canManage: boolean }) {
  const [tab, setTab] = useState<'banks' | 'chart' | 'mappings' | 'tax' | 'periods' | 'general'>(
    'banks',
  );
  return (
    <section>
      <div className="toolbar">
        <h2>Finance settings</h2>
        {(
          [
            ['banks', 'Bank accounts'],
            ['chart', 'Chart of accounts'],
            ['mappings', 'Posting accounts'],
            ['tax', 'VAT codes'],
            ['periods', 'Periods'],
            ['general', 'General'],
          ] as const
        ).map(([k, l]) => (
          <button key={k} className={tab === k ? 'primary' : ''} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>
      {tab === 'banks' && <BankAccounts canManage={canManage} />}
      {tab === 'chart' && <ChartOfAccounts canManage={canManage} />}
      {tab === 'mappings' && <Mappings canManage={canManage} />}
      {tab === 'tax' && <TaxCodes canManage={canManage} />}
      {tab === 'periods' && <Periods canManage={canManage} />}
      {tab === 'general' && <GeneralSettings canManage={canManage} />}
    </section>
  );
}

function BankAccounts({ canManage }: { canManage: boolean }) {
  const { data, error, reload } = useApi<BankAccount[]>('/finance/bank-accounts');
  const [f, setF] = useState({ code: '', name: '', bankName: '', iban: '', currency: 'AED' });
  const action = useAction();
  return (
    <Card title="Bank accounts">
      <ErrorText error={error ?? action.error} />
      <table className="lines">
        <thead>
          <tr>
            <th>Code</th>
            <th>Name</th>
            <th>Bank / IBAN</th>
            <th>Ledger account</th>
            <th className="num">Book balance</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((b) => (
            <tr key={b.id} className="click" onClick={() => go(`/banking/${b.id}`)}>
              <td>{b.code}</td>
              <td>{b.name}</td>
              <td>
                {b.bank_name} <span className="muted">{b.iban}</span>
              </td>
              <td>{b.account_code}</td>
              <td className="num">{money(b.book_balance, b.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {canManage && (
        <>
          <h4>Add a bank account</h4>
          <div className="grid">
            <Field label="Code">
              <input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
            </Field>
            <Field label="Name">
              <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
            </Field>
            <Field label="Bank">
              <input
                value={f.bankName}
                onChange={(e) => setF({ ...f, bankName: e.target.value })}
              />
            </Field>
            <Field label="IBAN">
              <input
                value={f.iban}
                onChange={(e) =>
                  setF({ ...f, iban: e.target.value.replace(/\s/g, '').toUpperCase() })
                }
              />
            </Field>
            <Field label="Currency">
              <input
                value={f.currency}
                onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })}
                size={4}
              />
            </Field>
          </div>
          <button
            className="primary"
            disabled={action.busy || !f.code || !f.name}
            onClick={() =>
              action.run(async () => {
                await post('/finance/bank-accounts', {
                  code: f.code,
                  name: f.name,
                  bankName: f.bankName || null,
                  iban: f.iban || null,
                  currency: f.currency,
                });
                setF({ code: '', name: '', bankName: '', iban: '', currency: 'AED' });
                await reload();
              })
            }
          >
            Add (creates its ledger account)
          </button>
        </>
      )}
    </Card>
  );
}

function ChartOfAccounts({ canManage }: { canManage: boolean }) {
  const { data, error, reload } = useApi<Account[]>('/finance/accounts?includeInactive=true');
  const [f, setF] = useState({ code: '', name: '', parentId: '' });
  const action = useAction();
  const parent = data?.find((a) => a.id === f.parentId);
  return (
    <Card title="Chart of accounts">
      <ErrorText error={error ?? action.error} />
      <table className="lines">
        <tbody>
          {data?.map((a) => (
            <tr key={a.id} className={a.is_postable ? '' : 'section-row'}>
              <td>{a.code}</td>
              <td>
                {a.parent_id && a.is_postable && <span className="muted">↳ </span>}
                {a.name}
                {!a.is_active && <span className="muted"> (inactive)</span>}
              </td>
              <td className="muted">{labelOf(a.subtype)}</td>
              <td>
                {canManage && a.is_postable && (
                  <button
                    disabled={action.busy}
                    onClick={() =>
                      action.run(async () => {
                        await patch(`/finance/accounts/${a.id}`, { isActive: !a.is_active });
                        await reload();
                      })
                    }
                  >
                    {a.is_active ? 'Deactivate' : 'Activate'}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {canManage && (
        <>
          <h4>Add an account</h4>
          <div className="grid">
            <Field label="Under">
              <select value={f.parentId} onChange={(e) => setF({ ...f, parentId: e.target.value })}>
                <option value="">–</option>
                {data
                  ?.filter((a) => !a.is_postable)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} {a.name}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="Code">
              <input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
            </Field>
            <Field label="Name" wide>
              <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
            </Field>
          </div>
          <button
            className="primary"
            disabled={action.busy || !parent || !f.code || !f.name}
            onClick={() =>
              action.run(async () => {
                const sub =
                  data?.find((a) => a.parent_id === parent!.id && a.is_postable)?.subtype ??
                  parent!.subtype;
                await post('/finance/accounts', {
                  code: f.code,
                  name: f.name,
                  type: parent!.type,
                  subtype:
                    sub === 'header'
                      ? parent!.type === 'expense'
                        ? 'operating_expense'
                        : parent!.type
                      : sub,
                  parentId: parent!.id,
                });
                setF({ code: '', name: '', parentId: f.parentId });
                await reload();
              })
            }
          >
            Add account
          </button>
        </>
      )}
    </Card>
  );
}

function Mappings({ canManage }: { canManage: boolean }) {
  const { data, error, reload } = useApi<
    {
      key: string;
      label: string;
      account_id: string | null;
      account_code: string | null;
      account_name: string | null;
    }[]
  >('/finance/mappings');
  const accounts = useAccounts();
  const action = useAction();
  return (
    <Card title="Accounts used by automatic postings">
      <p className="muted small">
        Invoices, bills, payments, stock movements and assets post to these accounts.
      </p>
      <ErrorText error={error ?? action.error} />
      <table className="lines">
        <tbody>
          {data?.map((m) => (
            <tr key={m.key}>
              <td>{m.label}</td>
              <td>
                {canManage ? (
                  <AccountSelect
                    accounts={accounts}
                    value={m.account_id ?? ''}
                    onChange={(v) =>
                      v &&
                      action.run(async () => {
                        await api(`/finance/mappings/${m.key}`, {
                          method: 'PUT',
                          body: JSON.stringify({ accountId: v }),
                        });
                        await reload();
                      })
                    }
                  />
                ) : (
                  `${m.account_code} ${m.account_name}`
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function TaxCodes({ canManage }: { canManage: boolean }) {
  const { data, error } = useApi<TaxCode[]>('/finance/tax-codes');
  return (
    <Card title="VAT codes">
      <ErrorText error={error} />
      <table className="lines">
        <thead>
          <tr>
            <th>Code</th>
            <th>Name</th>
            <th>Sales / purchases</th>
            <th>Treatment</th>
            <th className="num">Rate</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((t) => (
            <tr key={t.id}>
              <td>{t.code}</td>
              <td>{t.name}</td>
              <td>{t.direction === 'output' ? 'Sales' : 'Purchases'}</td>
              <td>{labelOf(t.kind)}</td>
              <td className="num">{Number(t.rate)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
      {canManage && (
        <p className="muted small">
          Codes follow the FTA treatments used on the VAT 201 return. Rates can be changed until a
          code has postings.
        </p>
      )}
    </Card>
  );
}

function Periods({ canManage }: { canManage: boolean }) {
  const [year, setYear] = useState(new Date().getFullYear());
  const { data, error, reload } = useApi<
    {
      id: string;
      fiscal_year: number;
      period_no: number;
      start_date: string;
      end_date: string;
      status: string;
    }[]
  >(`/finance/periods?year=${year}`);
  const action = useAction();
  return (
    <Card
      title="Accounting periods"
      actions={
        <>
          <button onClick={() => setYear(year - 1)}>←</button> {year}{' '}
          <button onClick={() => setYear(year + 1)}>→</button>
        </>
      }
    >
      <p className="muted small">
        Close a month once it is reconciled; nothing can then be posted into it until it is
        reopened.
      </p>
      <ErrorText error={error ?? action.error} />
      <table className="lines">
        <tbody>
          {data?.map((p) => (
            <tr key={p.id}>
              <td>{p.period_no}</td>
              <td>
                {date(p.start_date)} – {date(p.end_date)}
              </td>
              <td>
                <Status value={p.status} />
              </td>
              <td>
                {canManage && (
                  <button
                    disabled={action.busy}
                    onClick={() =>
                      action.run(async () => {
                        await post(`/finance/periods/${p.id}/status`, {
                          status: p.status === 'open' ? 'closed' : 'open',
                        });
                        await reload();
                      })
                    }
                  >
                    {p.status === 'open' ? 'Close' : 'Reopen'}
                  </button>
                )}
              </td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td className="muted">
                Periods are created when the first posting of the year is made.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </Card>
  );
}

function GeneralSettings({ canManage }: { canManage: boolean }) {
  const { data, error, setData } = useApi<{
    default_emirate: string;
    price_tolerance_pct: string;
    customer_terms_days: number;
    supplier_terms_days: number;
    lock_date: string | null;
    invoice_footer: string | null;
    bank_details: string | null;
  }>('/finance/settings');
  const action = useAction();
  if (!data) return <ErrorText error={error} />;
  const set = (k: keyof typeof data, v: string | number | null) => setData({ ...data, [k]: v });
  return (
    <Card title="General">
      <div className="grid">
        <Field label="Default place of supply (VAT box 1)">
          <select
            value={data.default_emirate}
            disabled={!canManage}
            onChange={(e) => set('default_emirate', e.target.value)}
          >
            {[
              'abu_dhabi',
              'dubai',
              'sharjah',
              'ajman',
              'umm_al_quwain',
              'ras_al_khaimah',
              'fujairah',
            ].map((e) => (
              <option key={e} value={e}>
                {labelOf(e)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Bill price tolerance (%)">
          <input
            value={plain(data.price_tolerance_pct)}
            disabled={!canManage}
            onChange={(e) => set('price_tolerance_pct', e.target.value)}
          />
        </Field>
        <Field label="Customer terms (days)">
          <input
            value={data.customer_terms_days}
            disabled={!canManage}
            onChange={(e) => set('customer_terms_days', Number(e.target.value))}
          />
        </Field>
        <Field label="Supplier terms (days)">
          <input
            value={data.supplier_terms_days}
            disabled={!canManage}
            onChange={(e) => set('supplier_terms_days', Number(e.target.value))}
          />
        </Field>
        <Field label="Lock date (nothing posts on or before)">
          <input
            type="date"
            value={data.lock_date ?? ''}
            disabled={!canManage}
            onChange={(e) => set('lock_date', e.target.value || null)}
          />
        </Field>
        <Field label="Bank details printed on invoices" wide>
          <textarea
            rows={3}
            value={data.bank_details ?? ''}
            disabled={!canManage}
            onChange={(e) => set('bank_details', e.target.value)}
          />
        </Field>
        <Field label="Invoice footer" wide>
          <textarea
            rows={2}
            value={data.invoice_footer ?? ''}
            disabled={!canManage}
            onChange={(e) => set('invoice_footer', e.target.value)}
          />
        </Field>
      </div>
      <ErrorText error={action.error} />
      {canManage && (
        <button
          className="primary"
          disabled={action.busy}
          onClick={() =>
            action.run(async () =>
              setData(
                await patch('/finance/settings', {
                  defaultEmirate: data.default_emirate,
                  priceTolerancePct: plain(data.price_tolerance_pct),
                  customerTermsDays: data.customer_terms_days,
                  supplierTermsDays: data.supplier_terms_days,
                  lockDate: data.lock_date,
                  invoiceFooter: data.invoice_footer || null,
                  bankDetails: data.bank_details || null,
                }),
              ),
            )
          }
        >
          Save
        </button>
      )}
    </Card>
  );
}
