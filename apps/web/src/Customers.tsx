import { useState } from 'react';
import { api } from './api';
import { Card, date, ErrorText, Field, go, Link, money, Status, useAction, useApi } from './ui';
import { LegacyHistory } from './Legacy';

interface Address {
  line1?: string;
  city?: string;
  emirate?: string;
  poBox?: string;
  country?: string;
}
export interface Customer {
  id: string;
  code: string;
  name: string;
  name_ar: string | null;
  kind: string;
  status: string;
  industry: string | null;
  vat_trn: string | null;
  trade_license_no: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  billing_address: Address;
  payment_terms: string | null;
  credit_limit: string | null;
  account_manager_id: string | null;
  account_manager_name: string | null;
  notes: string | null;
  open_opportunities?: string;
}
interface Contact {
  id: string;
  name: string;
  job_title: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  is_primary: boolean;
  is_active: boolean;
}
interface Activity {
  id: string;
  kind: string;
  subject: string;
  body: string | null;
  due_at: string | null;
  done_at: string | null;
  owner_name: string | null;
  created_at: string;
}
interface CustomerDetail extends Customer {
  contacts: Contact[];
  opportunities: {
    id: string;
    number: string;
    title: string;
    stage: string;
    estimated_value: string | null;
  }[];
  activities: Activity[];
}
interface QuoteRow {
  id: string;
  number: string;
  revision: number;
  project_name: string;
  status: string;
  max_grand_total: string | null;
  quote_date: string;
}

export function CustomerList({ canEdit }: { canEdit: boolean }) {
  const [search, setSearch] = useState('');
  const { data, error } = useApi<Customer[]>(
    `/customers${search ? `?search=${encodeURIComponent(search)}` : ''}`,
  );
  const [creating, setCreating] = useState(false);
  return (
    <section>
      <div className="toolbar">
        <h2>Customers</h2>
        <input
          placeholder="Search name, code, email"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="grow" />
        {canEdit && <button onClick={() => setCreating(true)}>New customer</button>}
      </div>
      {creating && (
        <Card title="New customer">
          <CustomerForm
            onSaved={(c) => go(`/customers/${c.id}`)}
            onCancel={() => setCreating(false)}
          />
        </Card>
      )}
      <ErrorText error={error} />
      <table>
        <thead>
          <tr>
            <th>Code</th>
            <th>Name</th>
            <th>Status</th>
            <th>Account manager</th>
            <th className="num">Open opportunities</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((c) => (
            <tr key={c.id} className="click" onClick={() => go(`/customers/${c.id}`)}>
              <td>{c.code}</td>
              <td>
                <strong>{c.name}</strong>
                {c.billing_address?.city && <div className="muted">{c.billing_address.city}</div>}
              </td>
              <td>
                <Status value={c.status} />
              </td>
              <td>{c.account_manager_name ?? '–'}</td>
              <td className="num">{c.open_opportunities ?? 0}</td>
            </tr>
          ))}
          {data?.length === 0 && (
            <tr>
              <td colSpan={5} className="muted">
                No customers yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

function CustomerForm({
  customer,
  onSaved,
  onCancel,
}: {
  customer?: Customer;
  onSaved: (c: Customer) => void;
  onCancel: () => void;
}) {
  const [f, setF] = useState({
    name: customer?.name ?? '',
    nameAr: customer?.name_ar ?? '',
    kind: customer?.kind ?? 'company',
    status: customer?.status ?? 'active',
    industry: customer?.industry ?? '',
    vatTrn: customer?.vat_trn ?? '',
    tradeLicenseNo: customer?.trade_license_no ?? '',
    email: customer?.email ?? '',
    phone: customer?.phone ?? '',
    website: customer?.website ?? '',
    line1: customer?.billing_address?.line1 ?? '',
    city: customer?.billing_address?.city ?? '',
    emirate: customer?.billing_address?.emirate ?? '',
    poBox: customer?.billing_address?.poBox ?? '',
    country: customer?.billing_address?.country ?? 'United Arab Emirates',
    paymentTerms: customer?.payment_terms ?? '',
    creditLimit: customer?.credit_limit ? String(Number(customer.credit_limit)) : '',
    notes: customer?.notes ?? '',
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));
  const action = useAction();
  const nul = (v: string) => (v.trim() === '' ? null : v.trim());
  const save = () =>
    action.run(async () => {
      const body = {
        name: f.name,
        nameAr: nul(f.nameAr),
        kind: f.kind,
        status: f.status,
        industry: nul(f.industry),
        vatTrn: nul(f.vatTrn),
        tradeLicenseNo: nul(f.tradeLicenseNo),
        email: nul(f.email),
        phone: nul(f.phone),
        website: nul(f.website),
        billingAddress: {
          line1: f.line1,
          city: f.city,
          emirate: f.emirate,
          poBox: f.poBox,
          country: f.country,
        },
        paymentTerms: nul(f.paymentTerms),
        creditLimit: nul(f.creditLimit.replace(/,/g, '')),
        notes: nul(f.notes),
      };
      const saved = customer
        ? await api<Customer>(`/customers/${customer.id}`, {
            method: 'PATCH',
            body: JSON.stringify(body),
          })
        : await api<Customer>('/customers', { method: 'POST', body: JSON.stringify(body) });
      onSaved(saved);
    });
  return (
    <div className="form">
      <div className="grid">
        <Field label="Name">
          <input value={f.name} onChange={set('name')} required />
        </Field>
        <Field label="Name (Arabic)">
          <input value={f.nameAr} onChange={set('nameAr')} dir="rtl" />
        </Field>
        <Field label="Type">
          <select value={f.kind} onChange={set('kind')}>
            <option value="company">Company</option>
            <option value="government">Government</option>
            <option value="individual">Individual</option>
          </select>
        </Field>
        <Field label="Status">
          <select value={f.status} onChange={set('status')}>
            <option value="prospect">Prospect</option>
            <option value="active">Active</option>
            <option value="on_hold">On hold</option>
            <option value="inactive">Inactive</option>
          </select>
        </Field>
        <Field label="VAT TRN (15 digits)">
          <input value={f.vatTrn} onChange={set('vatTrn')} inputMode="numeric" />
        </Field>
        <Field label="Trade licence">
          <input value={f.tradeLicenseNo} onChange={set('tradeLicenseNo')} />
        </Field>
        <Field label="Industry">
          <input value={f.industry} onChange={set('industry')} />
        </Field>
        <Field label="Email">
          <input value={f.email} onChange={set('email')} type="email" />
        </Field>
        <Field label="Phone">
          <input value={f.phone} onChange={set('phone')} />
        </Field>
        <Field label="Website">
          <input value={f.website} onChange={set('website')} />
        </Field>
        <Field label="Address">
          <input value={f.line1} onChange={set('line1')} />
        </Field>
        <Field label="City">
          <input value={f.city} onChange={set('city')} />
        </Field>
        <Field label="Emirate">
          <input value={f.emirate} onChange={set('emirate')} />
        </Field>
        <Field label="P.O. Box">
          <input value={f.poBox} onChange={set('poBox')} />
        </Field>
        <Field label="Country">
          <input value={f.country} onChange={set('country')} />
        </Field>
        <Field label="Credit limit (AED)">
          <input value={f.creditLimit} onChange={set('creditLimit')} inputMode="decimal" />
        </Field>
        <Field label="Payment terms" wide>
          <input value={f.paymentTerms} onChange={set('paymentTerms')} />
        </Field>
        <Field label="Notes" wide>
          <textarea value={f.notes} onChange={set('notes')} rows={2} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button className="primary" onClick={save} disabled={action.busy || !f.name.trim()}>
          {action.busy ? 'Saving…' : 'Save'}
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

export function CustomerPage({
  id,
  canEdit,
  canQuote,
}: {
  id: string;
  canEdit: boolean;
  canQuote: boolean;
}) {
  const { data: c, error, reload } = useApi<CustomerDetail>(`/customers/${id}`);
  const quotes = useApi<QuoteRow[]>(canQuote ? `/quotations?customerId=${id}` : null);
  const [editing, setEditing] = useState(false);
  if (!c) return <ErrorText error={error} />;
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/customers">← Customers</Link>
      </div>
      <div className="toolbar">
        <h2>
          {c.name} <span className="muted">{c.code}</span>
        </h2>
        <Status value={c.status} />
        <span className="grow" />
        {canEdit && !editing && <button onClick={() => setEditing(true)}>Edit</button>}
      </div>
      {editing ? (
        <Card title="Edit customer">
          <CustomerForm
            customer={c}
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
            <dt>TRN</dt>
            <dd>{c.vat_trn ?? '–'}</dd>
            <dt>Address</dt>
            <dd>
              {[c.billing_address?.line1, c.billing_address?.city, c.billing_address?.country]
                .filter(Boolean)
                .join(', ') || '–'}
            </dd>
            <dt>Email / phone</dt>
            <dd>{[c.email, c.phone].filter(Boolean).join(' · ') || '–'}</dd>
            <dt>Payment terms</dt>
            <dd>{c.payment_terms ?? '–'}</dd>
            <dt>Credit limit</dt>
            <dd>{money(c.credit_limit, 'AED')}</dd>
            <dt>Account manager</dt>
            <dd>{c.account_manager_name ?? '–'}</dd>
          </dl>
          {c.notes && <p className="muted pre">{c.notes}</p>}
        </Card>
      )}
      <Contacts customerId={id} contacts={c.contacts} canEdit={canEdit} onChange={reload} />
      <Card
        title="Opportunities"
        actions={<Link to={`/pipeline?customer=${id}`}>Open pipeline</Link>}
      >
        <table>
          <tbody>
            {c.opportunities.map((o) => (
              <tr key={o.id} className="click" onClick={() => go(`/opportunities/${o.id}`)}>
                <td>{o.number}</td>
                <td>{o.title}</td>
                <td>
                  <Status value={o.stage} />
                </td>
                <td className="num">{money(o.estimated_value, 'AED')}</td>
              </tr>
            ))}
            {!c.opportunities.length && (
              <tr>
                <td className="muted">No opportunities.</td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
      {canQuote && (
        <Card title="Quotations">
          <table>
            <tbody>
              {quotes.data?.map((q) => (
                <tr key={q.id} className="click" onClick={() => go(`/quotations/${q.id}`)}>
                  <td>
                    {q.number}
                    {q.revision ? ` Rev ${q.revision}` : ''}
                  </td>
                  <td>{q.project_name}</td>
                  <td>{date(q.quote_date)}</td>
                  <td>
                    <Status value={q.status} />
                  </td>
                  <td className="num">{money(q.max_grand_total, 'AED')}</td>
                </tr>
              ))}
              {quotes.data?.length === 0 && (
                <tr>
                  <td className="muted">No quotations.</td>
                </tr>
              )}
            </tbody>
          </table>
        </Card>
      )}
      <Activities customerId={id} activities={c.activities} canEdit={canEdit} onChange={reload} />
      <LegacyHistory customerId={id} title="History before the ERP" />
    </section>
  );
}

function Contacts({
  customerId,
  contacts,
  canEdit,
  onChange,
}: {
  customerId: string;
  contacts: Contact[];
  canEdit: boolean;
  onChange: () => void;
}) {
  const empty = { name: '', jobTitle: '', email: '', phone: '', mobile: '', isPrimary: false };
  const [f, setF] = useState(empty);
  const [adding, setAdding] = useState(false);
  const action = useAction();
  const nul = (v: string) => (v.trim() ? v.trim() : null);
  return (
    <Card
      title="Contacts"
      actions={canEdit && !adding && <button onClick={() => setAdding(true)}>Add contact</button>}
    >
      <table>
        <tbody>
          {contacts.map((c) => (
            <tr key={c.id} className={c.is_active ? '' : 'inactive'}>
              <td>
                <strong>{c.name}</strong>
                {c.is_primary && <span className="tag">Primary</span>}
                <div className="muted">{c.job_title}</div>
              </td>
              <td>{c.email}</td>
              <td>{[c.mobile, c.phone].filter(Boolean).join(' · ')}</td>
              <td className="actions">
                {canEdit && !c.is_primary && (
                  <button
                    onClick={() =>
                      action.run(async () => {
                        await api(`/contacts/${c.id}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ isPrimary: true }),
                        });
                        onChange();
                      })
                    }
                  >
                    Make primary
                  </button>
                )}
              </td>
            </tr>
          ))}
          {!contacts.length && (
            <tr>
              <td className="muted">No contacts.</td>
            </tr>
          )}
        </tbody>
      </table>
      {adding && (
        <div className="form inline">
          <input
            placeholder="Name"
            value={f.name}
            onChange={(e) => setF({ ...f, name: e.target.value })}
          />
          <input
            placeholder="Job title"
            value={f.jobTitle}
            onChange={(e) => setF({ ...f, jobTitle: e.target.value })}
          />
          <input
            placeholder="Email"
            value={f.email}
            onChange={(e) => setF({ ...f, email: e.target.value })}
          />
          <input
            placeholder="Mobile"
            value={f.mobile}
            onChange={(e) => setF({ ...f, mobile: e.target.value })}
          />
          <label className="check">
            <input
              type="checkbox"
              checked={f.isPrimary}
              onChange={(e) => setF({ ...f, isPrimary: e.target.checked })}
            />{' '}
            Primary
          </label>
          <button
            className="primary"
            disabled={!f.name.trim() || action.busy}
            onClick={() =>
              action.run(async () => {
                await api(`/customers/${customerId}/contacts`, {
                  method: 'POST',
                  body: JSON.stringify({
                    name: f.name,
                    jobTitle: nul(f.jobTitle),
                    email: nul(f.email),
                    mobile: nul(f.mobile),
                    isPrimary: f.isPrimary,
                  }),
                });
                setF(empty);
                setAdding(false);
                onChange();
              })
            }
          >
            Add
          </button>
          <button onClick={() => setAdding(false)}>Cancel</button>
        </div>
      )}
      <ErrorText error={action.error} />
    </Card>
  );
}

export function Activities({
  customerId,
  opportunityId,
  activities,
  canEdit,
  onChange,
}: {
  customerId: string;
  opportunityId?: string;
  activities: Activity[];
  canEdit: boolean;
  onChange: () => void;
}) {
  const [kind, setKind] = useState('note');
  const [subject, setSubject] = useState('');
  const [due, setDue] = useState('');
  const action = useAction();
  return (
    <Card title="Activity">
      {canEdit && (
        <div className="form inline">
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="note">Note</option>
            <option value="call">Call</option>
            <option value="meeting">Meeting</option>
            <option value="email">Email</option>
            <option value="task">Follow-up task</option>
          </select>
          <input
            className="grow"
            placeholder="What happened, or what to do next"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
          />
          {kind === 'task' && (
            <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
          )}
          <button
            disabled={!subject.trim() || action.busy}
            onClick={() =>
              action.run(async () => {
                await api('/activities', {
                  method: 'POST',
                  body: JSON.stringify({
                    customerId,
                    opportunityId: opportunityId ?? null,
                    kind,
                    subject,
                    dueAt: due ? new Date(`${due}T09:00:00`).toISOString() : null,
                  }),
                });
                setSubject('');
                setDue('');
                onChange();
              })
            }
          >
            Add
          </button>
        </div>
      )}
      <ErrorText error={action.error} />
      <ul className="timeline">
        {activities.map((a) => (
          <li key={a.id} className={a.done_at ? 'done' : ''}>
            <span className="tag">{a.kind}</span> {a.subject}
            <span className="muted">
              {' '}
              · {a.owner_name} · {date(a.created_at)}
              {a.due_at && ` · due ${date(a.due_at)}`}
            </span>
            {a.kind === 'task' && canEdit && (
              <button
                className="link"
                onClick={() =>
                  action.run(async () => {
                    await api(`/activities/${a.id}/done`, {
                      method: 'POST',
                      body: JSON.stringify({ done: !a.done_at }),
                    });
                    onChange();
                  })
                }
              >
                {a.done_at ? 'Reopen' : 'Mark done'}
              </button>
            )}
          </li>
        ))}
        {!activities.length && <li className="muted">Nothing logged yet.</li>}
      </ul>
    </Card>
  );
}
