import { useState } from 'react';
import { EmailButton } from './EmailDocument';
import {
  Card,
  date,
  ErrorText,
  Field,
  go,
  Link,
  money,
  openPdf,
  post,
  Status,
  useAction,
  useApi,
} from './ui';

interface Party {
  id: string;
  code: string;
  name: string;
}

interface StatementLine {
  date: string;
  type: 'invoice' | 'credit_note' | 'receipt';
  id: string;
  number: string;
  reference: string | null;
  due_date: string | null;
  debit: string;
  credit: string;
  balance: string;
  open: string | null;
  retention_held: string | null;
  days_overdue: number | null;
}
interface Statement {
  customer: Party;
  currency: string;
  from: string;
  to: string;
  opening_balance: string;
  closing_balance: string;
  retention_held: string;
  due_now: string;
  overdue: string;
  ageing: Record<'current' | '1_30' | '31_60' | '61_90' | 'over_90', string>;
  lines: StatementLine[];
}

const BUCKET_LABELS: [keyof Statement['ageing'], string][] = [
  ['current', 'Not yet due'],
  ['1_30', '1–30 days'],
  ['31_60', '31–60 days'],
  ['61_90', '61–90 days'],
  ['over_90', 'Over 90 days'],
];

const LINK: Record<StatementLine['type'], string> = {
  invoice: '/invoices',
  credit_note: '/invoices',
  receipt: '/payments',
};

/**
 * Statement of account (G21): what a customer owes, aged, with retention
 * shown apart. The same statement is printed or emailed as the payment
 * reminder.
 */
export function StatementPage({ customerId, canSend }: { customerId?: string; canSend: boolean }) {
  const customers = useApi<Party[]>('/customers').data;
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const q = new URLSearchParams();
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  const { data: s, error } = useApi<Statement>(
    customerId ? `/finance/statements/${customerId}?${q.toString()}` : null,
  );
  const action = useAction();
  return (
    <section className="page">
      <div className="toolbar">
        <h2>Customer statements</h2>
        <span className="grow" />
        {s && (
          <>
            <button
              disabled={action.busy}
              onClick={() => action.run(() => openPdf(`/finance/statements/${s.customer.id}/pdf`))}
            >
              Print / PDF
            </button>
            {canSend && (
              <EmailButton
                type="customer_statement"
                id={s.customer.id}
                primary
                label={Number(s.overdue) > 0 ? 'Email payment reminder' : 'Email statement'}
              />
            )}
          </>
        )}
      </div>
      <Card>
        <div className="grid">
          <Field label="Customer">
            <select
              value={customerId ?? ''}
              onChange={(e) => go(e.target.value ? `/statements/${e.target.value}` : '/statements')}
            >
              <option value="">Choose a customer…</option>
              {customers?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.code} {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="From">
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="To">
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
        </div>
      </Card>
      <ErrorText error={error ?? action.error} />
      {s && (
        <>
          <Card>
            <dl className="facts">
              <dt>Period</dt>
              <dd>
                {date(s.from)} – {date(s.to)}
              </dd>
              <dt>Opening balance</dt>
              <dd>{money(s.opening_balance, s.currency)}</dd>
              <dt>Closing balance</dt>
              <dd>
                <strong>{money(s.closing_balance, s.currency)}</strong>
              </dd>
              {Number(s.retention_held) > 0 && (
                <>
                  <dt>Retention held</dt>
                  <dd>
                    {money(s.retention_held, s.currency)}{' '}
                    <span className="muted">not due until released after the DLP</span>
                  </dd>
                </>
              )}
              <dt>Due now</dt>
              <dd>{money(s.due_now, s.currency)}</dd>
              <dt>Overdue</dt>
              <dd className={Number(s.overdue) > 0 ? 'warning' : undefined}>
                {money(s.overdue, s.currency)}
              </dd>
            </dl>
            <table className="lines">
              <thead>
                <tr>
                  {BUCKET_LABELS.map(([, label]) => (
                    <th key={label} className="num">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  {BUCKET_LABELS.map(([k]) => (
                    <td key={k} className="num">
                      {money(s.ageing[k])}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </Card>
          <Card title="Transactions">
            {s.lines.length === 0 ? (
              <p className="muted">Nothing in this period.</p>
            ) : (
              <table className="lines">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Document</th>
                    <th>Reference</th>
                    <th>Due</th>
                    <th className="num">Debit</th>
                    <th className="num">Credit</th>
                    <th className="num">Balance</th>
                    <th className="num">Open</th>
                  </tr>
                </thead>
                <tbody>
                  {s.lines.map((l) => (
                    <tr key={`${l.type}:${l.id}`}>
                      <td>{date(l.date)}</td>
                      <td>
                        <Link to={`${LINK[l.type]}/${l.id}`}>{l.number}</Link>
                      </td>
                      <td>{l.reference ?? ''}</td>
                      <td>
                        {l.due_date ? date(l.due_date) : ''}
                        {l.days_overdue ? (
                          <span className="warning"> · {l.days_overdue} days late</span>
                        ) : null}
                      </td>
                      <td className="num">{Number(l.debit) ? money(l.debit) : ''}</td>
                      <td className="num">{Number(l.credit) ? money(l.credit) : ''}</td>
                      <td className="num">{money(l.balance)}</td>
                      <td className="num">
                        {l.open ? money(l.open) : ''}
                        {l.retention_held && (
                          <span className="muted small">
                            {' '}
                            · retention {money(l.retention_held)}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </>
      )}
    </section>
  );
}

interface Cheque {
  id: string;
  customer_id: string;
  customer_name: string;
  cheque_no: string;
  bank_name: string;
  cheque_date: string;
  amount: string;
  currency: string;
  status: 'held' | 'deposited' | 'cleared' | 'bounced' | 'returned';
  payment_id: string | null;
  payment_number: string | null;
  notes: string | null;
}

const NEXT: Record<Cheque['status'], { status: string; label: string }[]> = {
  held: [
    { status: 'deposited', label: 'Deposited' },
    { status: 'returned', label: 'Returned to customer' },
  ],
  deposited: [
    { status: 'cleared', label: 'Cleared' },
    { status: 'bounced', label: 'Bounced' },
  ],
  bounced: [
    { status: 'deposited', label: 'Deposited again' },
    { status: 'returned', label: 'Returned to customer' },
  ],
  cleared: [],
  returned: [],
};

/**
 * Post-dated cheques register (G21): cheques received are held until their
 * date, deposited, then cleared against the receipt or marked bounced.
 */
export function ChequesPage({ canManage }: { canManage: boolean }) {
  const [filter, setFilter] = useState('open');
  const { data, error, reload } = useApi<Cheque[]>(
    `/finance/cheques${filter ? `?status=${filter}` : ''}`,
  );
  const customers = useApi<Party[]>(canManage ? '/customers' : null).data;
  const [form, setForm] = useState<null | {
    customerId: string;
    chequeNo: string;
    bankName: string;
    chequeDate: string;
    amount: string;
  }>(null);
  const action = useAction();
  const todayIso = new Date().toISOString().slice(0, 10);
  const setStatus = (c: Cheque, status: string) => {
    let body: Record<string, string | null> = { status };
    if (status === 'cleared') {
      const paymentId = window.prompt(
        'Record the receipt first (Payments), then paste its ID or open the receipt and copy it from the address bar:',
      );
      if (!paymentId) return;
      body = { ...body, paymentId: paymentId.trim().split('/').pop() ?? null };
    }
    if (status === 'bounced' || status === 'returned') {
      const notes = window.prompt(status === 'bounced' ? 'Why did it bounce?' : 'Why returned?');
      if (!notes) return;
      body = { ...body, notes };
    }
    void action.run(async () => {
      await post(`/finance/cheques/${c.id}/status`, body);
      await reload();
    });
  };
  return (
    <section className="page">
      <div className="toolbar">
        <h2>Post-dated cheques</h2>
        <select value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="open">Open (held, deposited, bounced)</option>
          <option value="held">Held</option>
          <option value="cleared">Cleared</option>
          <option value="returned">Returned</option>
          <option value="">All</option>
        </select>
        <span className="grow" />
        {canManage && !form && (
          <button
            className="primary"
            onClick={() =>
              setForm({
                customerId: '',
                chequeNo: '',
                bankName: '',
                chequeDate: todayIso,
                amount: '',
              })
            }
          >
            Receive cheque
          </button>
        )}
      </div>
      {form && (
        <Card title="Receive a cheque">
          <div className="grid">
            <Field label="Customer">
              <select
                value={form.customerId}
                onChange={(e) => setForm({ ...form, customerId: e.target.value })}
              >
                <option value="">–</option>
                {customers?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code} {c.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Cheque number">
              <input
                value={form.chequeNo}
                onChange={(e) => setForm({ ...form, chequeNo: e.target.value })}
              />
            </Field>
            <Field label="Bank">
              <input
                value={form.bankName}
                onChange={(e) => setForm({ ...form, bankName: e.target.value })}
              />
            </Field>
            <Field label="Cheque date">
              <input
                type="date"
                value={form.chequeDate}
                onChange={(e) => setForm({ ...form, chequeDate: e.target.value })}
              />
            </Field>
            <Field label="Amount (AED)">
              <input
                value={form.amount}
                onChange={(e) => setForm({ ...form, amount: e.target.value })}
              />
            </Field>
          </div>
          <div className="buttons">
            <button
              className="primary"
              disabled={
                action.busy || !form.customerId || !form.chequeNo || !form.bankName || !form.amount
              }
              onClick={() =>
                action.run(async () => {
                  await post('/finance/cheques', form);
                  setForm(null);
                  await reload();
                })
              }
            >
              Save
            </button>
            <button onClick={() => setForm(null)}>Cancel</button>
          </div>
        </Card>
      )}
      <ErrorText error={error ?? action.error} />
      <Card>
        {!data?.length ? (
          <p className="muted">No cheques.</p>
        ) : (
          <table className="lines">
            <thead>
              <tr>
                <th>Cheque date</th>
                <th>Customer</th>
                <th>Cheque</th>
                <th className="num">Amount</th>
                <th>Status</th>
                <th>Receipt</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.map((c) => (
                <tr key={c.id}>
                  <td>
                    {date(c.cheque_date)}
                    {c.status === 'held' && c.cheque_date <= todayIso && (
                      <span className="warning"> · due for deposit</span>
                    )}
                  </td>
                  <td>
                    <Link to={`/statements/${c.customer_id}`}>{c.customer_name}</Link>
                  </td>
                  <td>
                    {c.cheque_no} <span className="muted">{c.bank_name}</span>
                    {c.notes && <span className="muted small"> · {c.notes}</span>}
                  </td>
                  <td className="num">{money(c.amount, c.currency)}</td>
                  <td>
                    <Status value={c.status} />
                  </td>
                  <td>
                    {c.payment_id ? (
                      <Link to={`/payments/${c.payment_id}`}>{c.payment_number}</Link>
                    ) : (
                      ''
                    )}
                  </td>
                  <td>
                    {canManage &&
                      NEXT[c.status].map((n) => (
                        <button
                          key={n.status}
                          className="link"
                          disabled={
                            action.busy || (n.status === 'deposited' && c.cheque_date > todayIso)
                          }
                          onClick={() => setStatus(c, n.status)}
                        >
                          {n.label}
                        </button>
                      ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </section>
  );
}
