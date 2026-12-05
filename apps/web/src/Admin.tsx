import { useEffect, useState } from 'react';
import { api } from './api';
import { Card, date, ErrorText, Field, plain, Status, useAction, useApi } from './ui';

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

interface RoleAssignment {
  assignment_id: string;
  role_id: string;
  code: string;
  name: string;
  company_id: string | null;
}
interface User {
  id: string;
  email: string;
  display_name: string;
  employee_no: string | null;
  job_title: string | null;
  manager_id: string | null;
  department_id: string | null;
  status: 'active' | 'inactive';
  last_login_at: string | null;
  roles: RoleAssignment[];
}
interface Role {
  id: string;
  code: string;
  name: string;
  description: string | null;
  permissions: string[];
}
interface Department {
  id: string;
  code: string;
  name: string;
  parent_id: string | null;
  is_active: boolean;
}

export function Users({ canManage, canAssign }: { canManage: boolean; canAssign: boolean }) {
  const [search, setSearch] = useState('');
  const users = useApi<User[]>(`/users${search ? `?search=${encodeURIComponent(search)}` : ''}`);
  const roles = useApi<Role[]>('/roles');
  const departments = useApi<Department[]>('/departments');
  const [editing, setEditing] = useState<User | 'new' | null>(null);
  const byId = new Map(users.data?.map((u) => [u.id, u]));
  const dept = new Map(departments.data?.map((d) => [d.id, d]));
  return (
    <section>
      <div className="toolbar">
        <h2>Users</h2>
        <input
          placeholder="Search name or email"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="grow" />
        {canManage && <button onClick={() => setEditing('new')}>Add user</button>}
      </div>
      <p className="muted small">
        With Microsoft 365 sign-in, people sign in with their work account; add them here first so
        that their roles are ready. The email must match their Microsoft 365 address.
      </p>
      <ErrorText error={users.error} />
      {editing && (
        <UserForm
          user={editing === 'new' ? null : editing}
          users={users.data ?? []}
          roles={roles.data ?? []}
          departments={departments.data ?? []}
          canManage={canManage}
          canAssign={canAssign}
          onDone={() => {
            setEditing(null);
            void users.reload();
          }}
        />
      )}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Job / department</th>
            <th>Reports to</th>
            <th>Roles</th>
            <th>Status</th>
            <th>Last sign-in</th>
          </tr>
        </thead>
        <tbody>
          {users.data?.map((u) => (
            <tr
              key={u.id}
              className={`${canManage || canAssign ? 'click' : ''} ${u.status === 'inactive' ? 'inactive' : ''}`}
              onClick={() => (canManage || canAssign) && setEditing(u)}
            >
              <td>
                <strong>{u.display_name}</strong>
                <div className="muted">{u.email}</div>
              </td>
              <td>
                {u.job_title ?? '–'}
                {u.department_id && <div className="muted">{dept.get(u.department_id)?.name}</div>}
              </td>
              <td>{u.manager_id ? (byId.get(u.manager_id)?.display_name ?? '–') : '–'}</td>
              <td>
                {u.roles.map((r) => (
                  <span
                    key={r.assignment_id}
                    className="tag"
                    title={r.company_id ? 'This company' : 'All companies'}
                  >
                    {r.name}
                    {!r.company_id && ' (group)'}
                  </span>
                ))}
              </td>
              <td>
                <Status value={u.status} />
              </td>
              <td>{date(u.last_login_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function UserForm({
  user,
  users,
  roles,
  departments,
  canManage,
  canAssign,
  onDone,
}: {
  user: User | null;
  users: User[];
  roles: Role[];
  departments: Department[];
  canManage: boolean;
  canAssign: boolean;
  onDone: () => void;
}) {
  const [f, setF] = useState({
    email: user?.email ?? '',
    displayName: user?.display_name ?? '',
    employeeNo: user?.employee_no ?? '',
    jobTitle: user?.job_title ?? '',
    managerId: user?.manager_id ?? '',
    departmentId: user?.department_id ?? '',
  });
  const [assignments, setAssignments] = useState<RoleAssignment[]>(user?.roles ?? []);
  const [newRole, setNewRole] = useState('');
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  const nul = (v: string) => (v.trim() ? v.trim() : null);
  const body = () => ({
    email: f.email.trim(),
    displayName: f.displayName,
    employeeNo: nul(f.employeeNo),
    jobTitle: nul(f.jobTitle),
    managerId: nul(f.managerId),
    departmentId: nul(f.departmentId),
  });
  const reloadRoles = async (id: string) => setAssignments((await api<User>(`/users/${id}`)).roles);
  return (
    <Card title={user ? user.display_name : 'New user'}>
      <div className="grid">
        <Field label="Email (work account)">
          <input value={f.email} onChange={set('email')} disabled={!canManage} type="email" />
        </Field>
        <Field label="Name">
          <input value={f.displayName} onChange={set('displayName')} disabled={!canManage} />
        </Field>
        <Field label="Job title">
          <input value={f.jobTitle} onChange={set('jobTitle')} disabled={!canManage} />
        </Field>
        <Field label="Employee no.">
          <input value={f.employeeNo} onChange={set('employeeNo')} disabled={!canManage} />
        </Field>
        <Field label="Reports to (approval step 'Manager')">
          <select value={f.managerId} onChange={set('managerId')} disabled={!canManage}>
            <option value="">–</option>
            {users
              .filter((u) => u.id !== user?.id && u.status === 'active')
              .map((u) => (
                <option key={u.id} value={u.id}>
                  {u.display_name}
                </option>
              ))}
          </select>
        </Field>
        <Field label="Department">
          <select value={f.departmentId} onChange={set('departmentId')} disabled={!canManage}>
            <option value="">–</option>
            {departments
              .filter((d) => d.is_active || d.id === f.departmentId)
              .map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
          </select>
        </Field>
      </div>
      {user && canAssign && (
        <div className="roles">
          <h4>Roles in this company</h4>
          {assignments.map((r) => (
            <span key={r.assignment_id} className="tag">
              {r.name}
              {!r.company_id && ' (group)'}
              <button
                className="link"
                aria-label={`Remove ${r.name}`}
                onClick={() =>
                  action.run(async () => {
                    await api(`/users/${user.id}/roles/${r.assignment_id}`, { method: 'DELETE' });
                    await reloadRoles(user.id);
                  })
                }
              >
                ✕
              </button>
            </span>
          ))}
          <span className="inline">
            <select value={newRole} onChange={(e) => setNewRole(e.target.value)}>
              <option value="">Add role…</option>
              {roles
                .filter((r) => !assignments.some((a) => a.role_id === r.id && a.company_id))
                .map((r) => (
                  <option key={r.id} value={r.id} title={r.description ?? ''}>
                    {r.name}
                  </option>
                ))}
            </select>
            <button
              disabled={!newRole || action.busy}
              onClick={() =>
                action.run(async () => {
                  await api(`/users/${user.id}/roles`, {
                    method: 'POST',
                    body: JSON.stringify({ roleId: newRole, scope: 'company' }),
                  });
                  setNewRole('');
                  await reloadRoles(user.id);
                })
              }
            >
              Add
            </button>
          </span>
        </div>
      )}
      <ErrorText error={action.error} />
      <div className="buttons">
        {canManage && (
          <button
            className="primary"
            disabled={action.busy || !f.email || !f.displayName.trim()}
            onClick={() =>
              action.run(async () => {
                if (user)
                  await api(`/users/${user.id}`, { method: 'PATCH', body: JSON.stringify(body()) });
                else await api('/users', { method: 'POST', body: JSON.stringify(body()) });
                onDone();
              })
            }
          >
            {user ? 'Save' : 'Create user'}
          </button>
        )}
        {canManage && user && (
          <button
            disabled={action.busy}
            onClick={() => {
              const status = user.status === 'active' ? 'inactive' : 'active';
              if (
                status === 'inactive' &&
                !window.confirm(`Deactivate ${user.display_name}? They can no longer sign in.`)
              )
                return;
              void action.run(async () => {
                await api(`/users/${user.id}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ status }),
                });
                onDone();
              });
            }}
          >
            {user.status === 'active' ? 'Deactivate' : 'Reactivate'}
          </button>
        )}
        <button onClick={onDone}>Close</button>
      </div>
      {!user && (
        <p className="muted small">Save the user first, then open it again to give roles.</p>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Company details, sites, departments, numbering
// ---------------------------------------------------------------------------

interface Company {
  id: string;
  code: string;
  legal_name: string;
  legal_name_ar: string | null;
  trade_license_no: string | null;
  vat_trn: string | null;
  corporate_tax_trn: string | null;
  base_currency: string;
  country: string;
  timezone: string;
  fiscal_year_start_month: number;
  default_vat_rate: string;
  address: Record<string, string | undefined>;
}
interface Site {
  id: string;
  code: string;
  name: string;
  kind: string;
  is_active: boolean;
}
interface Sequence {
  document_type: string;
  prefix: string;
  padding: number;
  reset_yearly: boolean;
  show_year: boolean;
  year_digits: number;
  next_value: string;
  current_year: number | null;
}

const ADDRESS_FIELDS = [
  ['line1', 'Address line 1'],
  ['line2', 'Address line 2'],
  ['poBox', 'P.O. Box'],
  ['city', 'City'],
  ['emirate', 'Emirate'],
  ['phone', 'Telephone'],
  ['mobile', 'Mobile'],
  ['email', 'Email'],
  ['website', 'Website'],
] as const;

export function CompanySettings({
  canManage,
  canSequences,
}: {
  canManage: boolean;
  canSequences: boolean;
}) {
  const company = useApi<Company>('/company');
  const [f, setF] = useState<Record<string, string>>({});
  const action = useAction();
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    const c = company.data;
    if (!c) return;
    setF({
      legalName: c.legal_name,
      legalNameAr: c.legal_name_ar ?? '',
      tradeLicenseNo: c.trade_license_no ?? '',
      vatTrn: c.vat_trn ?? '',
      corporateTaxTrn: c.corporate_tax_trn ?? '',
      defaultVatRate: plain(c.default_vat_rate),
      fiscalYearStartMonth: String(c.fiscal_year_start_month),
      timezone: c.timezone,
      ...Object.fromEntries(ADDRESS_FIELDS.map(([k]) => [`a.${k}`, c.address?.[k] ?? ''])),
    });
  }, [company.data]);
  if (!company.data) return <ErrorText error={company.error} />;
  const c = company.data;
  const input = (k: string, props: object = {}) => (
    <input
      value={f[k] ?? ''}
      disabled={!canManage}
      onChange={(e) => {
        setSaved(false);
        setF({ ...f, [k]: e.target.value });
      }}
      {...props}
    />
  );
  const nul = (k: string) => (f[k]?.trim() ? f[k].trim() : null);
  return (
    <section>
      <div className="toolbar">
        <h2>Company · {c.code}</h2>
      </div>
      <Card title="Legal and tax details">
        <div className="grid">
          <Field label="Legal name" wide>
            {input('legalName')}
          </Field>
          <Field label="Legal name (Arabic)" wide>
            {input('legalNameAr', { dir: 'rtl' })}
          </Field>
          <Field label="Trade licence no.">{input('tradeLicenseNo')}</Field>
          <Field label="VAT TRN (15 digits)">{input('vatTrn', { inputMode: 'numeric' })}</Field>
          <Field label="Corporate tax TRN">{input('corporateTaxTrn')}</Field>
          <Field label="Standard VAT rate %">
            {input('defaultVatRate', { inputMode: 'decimal' })}
          </Field>
          <Field label="Fiscal year starts (month 1–12)">
            {input('fiscalYearStartMonth', { inputMode: 'numeric' })}
          </Field>
          <Field label="Time zone">{input('timezone')}</Field>
          <Field label="Base currency">
            <input value={c.base_currency} disabled />
          </Field>
        </div>
      </Card>
      <Card title="Address and contact (printed on quotations)">
        <div className="grid">
          {ADDRESS_FIELDS.map(([k, label]) => (
            <Field key={k} label={label} wide={k === 'line1' || k === 'line2'}>
              {input(`a.${k}`)}
            </Field>
          ))}
        </div>
        <ErrorText error={action.error} />
        {canManage && (
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  const address: Record<string, string> = {
                    ...(c.address as Record<string, string>),
                  };
                  for (const [k] of ADDRESS_FIELDS) {
                    const v = f[`a.${k}`]?.trim();
                    if (v) address[k] = v;
                    else delete address[k];
                  }
                  company.setData(
                    await api<Company>('/company', {
                      method: 'PATCH',
                      body: JSON.stringify({
                        legalName: f.legalName,
                        legalNameAr: nul('legalNameAr'),
                        tradeLicenseNo: nul('tradeLicenseNo'),
                        vatTrn: nul('vatTrn'),
                        corporateTaxTrn: nul('corporateTaxTrn'),
                        defaultVatRate: Number(f.defaultVatRate),
                        fiscalYearStartMonth: Number(f.fiscalYearStartMonth),
                        timezone: f.timezone,
                        address,
                      }),
                    }),
                  );
                  setSaved(true);
                })
              }
            >
              Save company details
            </button>
            {saved && <span className="muted">Saved.</span>}
          </div>
        )}
      </Card>
      <Sites canManage={canManage} />
      <Departments canManage={canManage} />
      {canSequences && <Sequences />}
    </section>
  );
}

function Sites({ canManage }: { canManage: boolean }) {
  const sites = useApi<Site[]>('/sites');
  const [f, setF] = useState({ code: '', name: '', kind: 'office' });
  const action = useAction();
  return (
    <Card title="Sites">
      <table>
        <tbody>
          {sites.data?.map((s) => (
            <tr key={s.id} className={s.is_active ? '' : 'inactive'}>
              <td>{s.code}</td>
              <td>{s.name}</td>
              <td>{s.kind.replace('_', ' ')}</td>
              <td className="num">
                {canManage && (
                  <button
                    className="link"
                    onClick={() =>
                      action.run(async () => {
                        await api(`/sites/${s.id}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ isActive: !s.is_active }),
                        });
                        await sites.reload();
                      })
                    }
                  >
                    {s.is_active ? 'Deactivate' : 'Reactivate'}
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
            placeholder="Code"
            value={f.code}
            onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })}
          />
          <input
            className="grow"
            placeholder="Name"
            value={f.name}
            onChange={(e) => setF({ ...f, name: e.target.value })}
          />
          <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
            {['office', 'factory', 'warehouse', 'project_site', 'other'].map((k) => (
              <option key={k} value={k}>
                {k.replace('_', ' ')}
              </option>
            ))}
          </select>
          <button
            disabled={!f.code || !f.name.trim() || action.busy}
            onClick={() =>
              action.run(async () => {
                await api('/sites', { method: 'POST', body: JSON.stringify(f) });
                setF({ code: '', name: '', kind: 'office' });
                await sites.reload();
              })
            }
          >
            Add site
          </button>
        </div>
      )}
      <ErrorText error={action.error ?? sites.error} />
    </Card>
  );
}

function Departments({ canManage }: { canManage: boolean }) {
  const departments = useApi<Department[]>('/departments');
  const [f, setF] = useState({ code: '', name: '', parentId: '' });
  const action = useAction();
  const byId = new Map(departments.data?.map((d) => [d.id, d]));
  return (
    <Card title="Departments">
      <table>
        <tbody>
          {departments.data?.map((d) => (
            <tr key={d.id} className={d.is_active ? '' : 'inactive'}>
              <td>{d.code}</td>
              <td>{d.name}</td>
              <td className="muted">
                {d.parent_id ? `under ${byId.get(d.parent_id)?.name ?? ''}` : ''}
              </td>
              <td className="num">
                {canManage && (
                  <button
                    className="link"
                    onClick={() =>
                      action.run(async () => {
                        await api(`/departments/${d.id}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ isActive: !d.is_active }),
                        });
                        await departments.reload();
                      })
                    }
                  >
                    {d.is_active ? 'Deactivate' : 'Reactivate'}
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
            placeholder="Code"
            value={f.code}
            onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })}
          />
          <input
            className="grow"
            placeholder="Name"
            value={f.name}
            onChange={(e) => setF({ ...f, name: e.target.value })}
          />
          <select value={f.parentId} onChange={(e) => setF({ ...f, parentId: e.target.value })}>
            <option value="">Top level</option>
            {departments.data
              ?.filter((d) => d.is_active)
              .map((d) => (
                <option key={d.id} value={d.id}>
                  under {d.name}
                </option>
              ))}
          </select>
          <button
            disabled={!f.code || !f.name.trim() || action.busy}
            onClick={() =>
              action.run(async () => {
                await api('/departments', {
                  method: 'POST',
                  body: JSON.stringify({
                    code: f.code,
                    name: f.name,
                    parentId: f.parentId || null,
                  }),
                });
                setF({ code: '', name: '', parentId: '' });
                await departments.reload();
              })
            }
          >
            Add department
          </button>
        </div>
      )}
      <ErrorText error={action.error ?? departments.error} />
    </Card>
  );
}

function formatPreview(
  s: { prefix: string; padding: number; show_year: boolean; year_digits: number },
  n: number,
) {
  const year = new Date().getFullYear();
  const y = s.year_digits === 2 ? String(year % 100).padStart(2, '0') : String(year);
  return [s.prefix, s.show_year ? y : null, String(n).padStart(s.padding, '0')]
    .filter(Boolean)
    .join('-');
}

function Sequences() {
  const sequences = useApi<Sequence[]>('/sequences');
  const [edit, setEdit] = useState<Record<string, Sequence>>({});
  const action = useAction();
  return (
    <Card title="Document numbering">
      <table>
        <thead>
          <tr>
            <th>Document</th>
            <th>Prefix</th>
            <th>Digits</th>
            <th>Year in number</th>
            <th>Restart each year</th>
            <th>Next number</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {sequences.data?.map((orig) => {
            const s = edit[orig.document_type] ?? orig;
            const set = (patch: Partial<Sequence>) =>
              setEdit({ ...edit, [orig.document_type]: { ...s, ...patch } });
            const changed = !!edit[orig.document_type];
            return (
              <tr key={orig.document_type}>
                <td>{orig.document_type.replace(/_/g, ' ')}</td>
                <td>
                  <input
                    className="cur"
                    value={s.prefix}
                    onChange={(e) => set({ prefix: e.target.value.toUpperCase() })}
                  />
                </td>
                <td>
                  <input
                    className="n"
                    value={s.padding}
                    inputMode="numeric"
                    onChange={(e) => set({ padding: Number(e.target.value) || 1 })}
                  />
                </td>
                <td>
                  <select
                    value={s.show_year ? String(s.year_digits) : 'none'}
                    onChange={(e) =>
                      e.target.value === 'none'
                        ? set({ show_year: false, reset_yearly: false })
                        : set({ show_year: true, year_digits: Number(e.target.value) })
                    }
                  >
                    <option value="4">2026</option>
                    <option value="2">26</option>
                    <option value="none">No year</option>
                  </select>
                </td>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Restart ${orig.document_type.replace(/_/g, ' ')} numbers each year`}
                    checked={s.reset_yearly}
                    disabled={!s.show_year}
                    onChange={(e) => set({ reset_yearly: e.target.checked })}
                  />
                </td>
                <td className="muted">{formatPreview(s, Number(orig.next_value))}</td>
                <td>
                  {changed && (
                    <button
                      disabled={action.busy}
                      onClick={() =>
                        action.run(async () => {
                          await api(`/sequences/${orig.document_type}`, {
                            method: 'PUT',
                            body: JSON.stringify({
                              prefix: s.prefix,
                              padding: s.padding,
                              resetYearly: s.reset_yearly,
                              showYear: s.show_year,
                              yearDigits: s.year_digits,
                            }),
                          });
                          const { [orig.document_type]: _done, ...rest } = edit;
                          setEdit(rest);
                          await sequences.reload();
                        })
                      }
                    >
                      Save
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted small">
        Changing the format applies to the next number; numbers already issued stay as they are.
      </p>
      <ErrorText error={action.error ?? sequences.error} />
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Sales settings (quotation defaults)
// ---------------------------------------------------------------------------

interface SalesSettings {
  fx_rates: Record<string, string>;
  default_cost_currency: string;
  default_shipping_pct: string;
  default_margin_pct: string;
  min_margin_pct: string;
  warranty_cost_pct_per_year: string;
  warranty_margin_pct: string;
  validity_days: number;
  incoterms: string | null;
  payment_terms: string | null;
  delivery_terms: string | null;
  warranty_terms: string | null;
  notes: string | null;
  contact_email: string | null;
  proposal_why_us?: string | null;
  proposal_references?: string | null;
  po_tolerance_pct: string;
  default_credit_limit: string | null;
}

export function SalesSettingsPage({ canManage }: { canManage: boolean }) {
  const settings = useApi<SalesSettings>('/sales/settings');
  const [f, setF] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const action = useAction();
  useEffect(() => {
    const s = settings.data;
    if (!s) return;
    setF({
      fx: Object.entries(s.fx_rates ?? {})
        .map(([k, v]) => `${k} ${plain(v)}`)
        .join(', '),
      defaultCostCurrency: s.default_cost_currency ?? '',
      defaultShippingPct: plain(s.default_shipping_pct),
      defaultMarginPct: plain(s.default_margin_pct),
      minMarginPct: plain(s.min_margin_pct),
      warrantyCostPctPerYear: plain(s.warranty_cost_pct_per_year),
      warrantyMarginPct: plain(s.warranty_margin_pct),
      validityDays: String(s.validity_days),
      incoterms: s.incoterms ?? '',
      paymentTerms: s.payment_terms ?? '',
      deliveryTerms: s.delivery_terms ?? '',
      warrantyTerms: s.warranty_terms ?? '',
      notes: s.notes ?? '',
      contactEmail: s.contact_email ?? '',
      proposalWhyUs: s.proposal_why_us ?? '',
      proposalReferences: s.proposal_references ?? '',
      poTolerancePct: plain(s.po_tolerance_pct),
      defaultCreditLimit: s.default_credit_limit === null ? '' : plain(s.default_credit_limit),
    });
  }, [settings.data]);
  if (!settings.data) return <ErrorText error={settings.error} />;
  // Users without the costing permission get only the selling-side fields.
  const costing = settings.data.default_margin_pct !== undefined;
  const field = (k: string, label: string, wide = false, area = false, placeholder?: string) => (
    <Field label={label} wide={wide}>
      {area ? (
        <textarea
          rows={area && placeholder ? 4 : 3}
          placeholder={placeholder}
          value={f[k] ?? ''}
          disabled={!canManage}
          onChange={(e) => change(k, e.target.value)}
        />
      ) : (
        <input
          value={f[k] ?? ''}
          disabled={!canManage}
          onChange={(e) => change(k, e.target.value)}
        />
      )}
    </Field>
  );
  const change = (k: string, v: string) => {
    setSaved(false);
    setF({ ...f, [k]: v });
  };
  const nul = (k: string) => (f[k]?.trim() ? f[k].trim() : null);
  return (
    <section>
      <div className="toolbar">
        <h2>Quotation defaults</h2>
      </div>
      <p className="muted small">
        New quotations start with these values; each quotation can change them.
      </p>
      {costing && (
        <Card title="Costing (visible to estimators only)">
          <div className="grid">
            {field('fx', 'Exchange rates to AED (e.g. USD 3.685, EUR 4.02)', true)}
            {field('defaultCostCurrency', 'Default cost currency')}
            {field('defaultShippingPct', 'Shipping & customs % on cost')}
            {field('defaultMarginPct', 'Default margin % (on price)')}
            {field('minMarginPct', 'Warn below margin %')}
            {field('warrantyCostPctPerYear', 'Warranty extension cost % of COGS per year')}
            {field('warrantyMarginPct', 'Warranty extension margin %')}
          </div>
        </Card>
      )}
      <Card title="Order review (when a deal is won)">
        <div className="grid">
          {field('poTolerancePct', 'Customer PO may differ from the quote by up to (%)')}
          {field(
            'defaultCreditLimit',
            'Credit limit for customers without their own (AED, blank = no limit)',
          )}
        </div>
      </Card>
      <Card title="Terms printed on quotations">
        <div className="grid">
          {field('validityDays', 'Validity (days)')}
          {field('contactEmail', 'Contact email on quotations')}
          {field('incoterms', 'Incoterms', true)}
          {field('paymentTerms', 'Payment', true)}
          {field('deliveryTerms', 'Delivery', true)}
          {field('warrantyTerms', 'Warranty', true)}
          {field('notes', 'Notes (scope, exclusions)', true, true)}
          {field(
            'proposalWhyUs',
            "Why SHASHAT, on every quotation's summary page (one 'Title: text' per line)",
            true,
            true,
            'Made in the UAE: Assembled and calibrated in our KIZAD facility.\nOne accountable team: Design, supply, installation and support.',
          )}
          {field(
            'proposalReferences',
            "Reference projects (one 'Project | Location | Detail' per line)",
            true,
            true,
            'Corporate headquarters lobby | Abu Dhabi | Indoor P1.5, 18 m²',
          )}
        </div>
        <ErrorText error={action.error} />
        {canManage && (
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  const fxRates: Record<string, string> = {};
                  if (costing)
                    for (const part of (f.fx ?? '').split(',')) {
                      const m = part.trim().match(/^([A-Za-z]{3})\s*[:=]?\s*([\d.]+)$/);
                      if (m) fxRates[m[1].toUpperCase()] = m[2];
                      else if (part.trim())
                        throw new Error(
                          `Exchange rate "${part.trim()}" should look like "USD 3.685"`,
                        );
                    }
                  settings.setData(
                    await api<SalesSettings>('/sales/settings', {
                      method: 'PUT',
                      body: JSON.stringify({
                        ...(costing && {
                          fxRates,
                          defaultCostCurrency: f.defaultCostCurrency.toUpperCase(),
                          defaultShippingPct: f.defaultShippingPct,
                          defaultMarginPct: f.defaultMarginPct,
                          minMarginPct: f.minMarginPct,
                          warrantyCostPctPerYear: f.warrantyCostPctPerYear,
                          warrantyMarginPct: f.warrantyMarginPct,
                        }),
                        validityDays: Number(f.validityDays) || 30,
                        incoterms: nul('incoterms'),
                        paymentTerms: nul('paymentTerms'),
                        deliveryTerms: nul('deliveryTerms'),
                        warrantyTerms: nul('warrantyTerms'),
                        notes: nul('notes'),
                        contactEmail: nul('contactEmail'),
                        proposalWhyUs: nul('proposalWhyUs'),
                        proposalReferences: nul('proposalReferences'),
                        poTolerancePct: f.poTolerancePct || '0',
                        defaultCreditLimit: nul('defaultCreditLimit'),
                      }),
                    }),
                  );
                  setSaved(true);
                })
              }
            >
              Save defaults
            </button>
            {saved && <span className="muted">Saved.</span>}
          </div>
        )}
      </Card>
    </section>
  );
}
