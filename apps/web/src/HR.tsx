import { useState } from 'react';
import { api, authHeaders } from './api';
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
  post,
  Status,
  useAction,
  useApi,
} from './ui';
import { currentUserId } from './api';
import { DataTable, type Column } from './DataTable';
import { t } from './i18n';
import { Icon } from './icons';

interface EmployeeRow {
  id: string;
  employee_no: string;
  first_name: string;
  last_name: string;
  job_title: string | null;
  department_name: string | null;
  manager_name: string | null;
  status: string;
  join_date: string;
  grade_code: string | null;
}
interface Employee extends EmployeeRow {
  user_id: string | null;
  work_email: string | null;
  phone: string | null;
  nationality: string | null;
  date_of_birth: string | null;
  home_address: string | null;
  emergency_contact: string | null;
  basic_salary: string | null;
  housing_allowance: string | null;
  transport_allowance: string | null;
  other_allowance: string | null;
  payment_method: string;
  bank_name: string | null;
  iban: string | null;
  mol_person_id: string | null;
  probation_end: string | null;
  contract_type: string;
  last_working_day: string | null;
  documents: { id: string; doc_type: string; number: string | null; expiry_date: string | null }[];
  training: {
    id: string;
    course: string;
    start_date: string;
    expiry_date: string | null;
    result: string | null;
  }[];
  salary_history?: {
    effective_date: string;
    basic_salary: string;
    housing_allowance: string;
    transport_allowance: string;
    other_allowance: string;
    reason: string | null;
  }[];
}
interface Balance {
  leave_type_id: string;
  code: string;
  name: string;
  entitled: string | null;
  taken: string;
  pending: string;
  available: string | null;
}
interface LeaveType {
  id: string;
  code: string;
  name: string;
  accrual: string;
  days_per_year: string;
  day_basis: string;
  requires_document: boolean;
  is_active: boolean;
}
interface LeaveRow {
  id: string;
  number: string;
  employee_no: string;
  employee_name: string;
  leave_name: string;
  start_date: string;
  end_date: string;
  days: string;
  status: string;
}
interface ClaimRow {
  id: string;
  number: string;
  employee_name?: string;
  title: string;
  total: string;
  status: string;
  pay_via: string;
  claim_date: string;
}
interface RunRow {
  id: string;
  number: string;
  period_year: number;
  period_month: number;
  status: string;
  employee_count: number;
  gross_total: string | null;
  net_total: string | null;
  gratuity_accrual: string | null;
  leave_accrual: string | null;
}
interface PayrollLine {
  id: string;
  employee_id: string;
  employee_no: string;
  employee_name: string;
  days_paid: string;
  unpaid_days: string;
  basic: string | null;
  gross: string | null;
  total_deductions: string | null;
  net: string | null;
  provider_net: string | null;
  variance: string | null;
  variance_note: string | null;
  gratuity_liability: string | null;
  leave_liability: string | null;
  is_final_settlement: boolean;
}
interface Run extends RunRow {
  exceptions: { code: string; employee_no?: string; message: string }[];
  lines: PayrollLine[];
  provider_imported_at: string | null;
  journal_number: string | null;
  approval: ApprovalSummary | null;
}

const name = (e: { first_name: string; last_name: string }) => `${e.first_name} ${e.last_name}`;
const month = (r: { period_year: number; period_month: number }) =>
  `${String(r.period_month).padStart(2, '0')}/${r.period_year}`;

// ---------------------------------------------------------------------------
// Self-service
// ---------------------------------------------------------------------------

export function MyHr() {
  const me = useApi<Employee>('/hr/me');
  if (me.error)
    return <p className="muted">No employee record is linked to your login yet. HR can link it.</p>;
  if (!me.data) return <p>Loading…</p>;
  return (
    <section>
      <div className="toolbar">
        <h2>My HR</h2>
        <span className="muted">
          {me.data.employee_no} · {me.data.job_title}
        </span>
      </div>
      <LeaveBox employeeId={me.data.id} self />
      <ClaimsBox employeeId={me.data.id} />
    </section>
  );
}

function LeaveBox({ employeeId, self }: { employeeId: string; self?: boolean }) {
  const bal = useApi<{ balances: Balance[] }>(`/hr/employees/${employeeId}/leave-balances`);
  const reqs = useApi<LeaveRow[]>(`/hr/leave?employeeId=${employeeId}`);
  const [adding, setAdding] = useState(false);
  return (
    <Card
      title="Leave"
      actions={self && <button onClick={() => setAdding(true)}>Request leave</button>}
    >
      <ErrorText error={bal.error ?? reqs.error} />
      {adding && (
        <NewLeave
          employeeId={self ? null : employeeId}
          onDone={() => {
            setAdding(false);
            void bal.reload();
            void reqs.reload();
          }}
        />
      )}
      <table>
        <thead>
          <tr>
            <th>Type</th>
            <th className="num">Entitled</th>
            <th className="num">Taken</th>
            <th className="num">Pending</th>
            <th className="num">Available</th>
          </tr>
        </thead>
        <tbody>
          {bal.data?.balances.map((b) => (
            <tr key={b.leave_type_id}>
              <td>{b.name}</td>
              <td className="num">{b.entitled ?? '–'}</td>
              <td className="num">{b.taken}</td>
              <td className="num">{b.pending}</td>
              <td className="num">{b.available ?? '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <LeaveTable rows={reqs.data} onChange={reqs.reload} canCancel />
    </Card>
  );
}

function LeaveTable({
  rows,
  onChange,
  canCancel,
}: {
  rows: LeaveRow[] | null;
  onChange: () => void;
  canCancel?: boolean;
}) {
  const action = useAction();
  return (
    <>
      <ErrorText error={action.error} />
      <table>
        <thead>
          <tr>
            <th>No.</th>
            <th>Employee</th>
            <th>Type</th>
            <th>Dates</th>
            <th className="num">Days</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows?.map((r) => (
            <tr key={r.id}>
              <td>{r.number}</td>
              <td>{r.employee_name}</td>
              <td>{r.leave_name}</td>
              <td>
                {date(r.start_date)} – {date(r.end_date)}
              </td>
              <td className="num">{Number(r.days)}</td>
              <td>
                <Status value={r.status} />
              </td>
              <td>
                {canCancel && ['draft', 'pending_approval', 'approved'].includes(r.status) && (
                  <button
                    disabled={action.busy}
                    onClick={() =>
                      action.run(() => post(`/hr/leave/${r.id}/cancel`).then(onChange))
                    }
                  >
                    Cancel
                  </button>
                )}
              </td>
            </tr>
          ))}
          {rows?.length === 0 && (
            <tr>
              <td colSpan={7} className="muted">
                No leave requests.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}

function NewLeave({ employeeId, onDone }: { employeeId: string | null; onDone: () => void }) {
  const types = useApi<LeaveType[]>('/hr/leave-types').data?.filter((t) => t.is_active);
  const [f, setF] = useState({
    leaveTypeId: '',
    startDate: '',
    endDate: '',
    halfDay: false,
    reason: '',
  });
  const action = useAction();
  return (
    <Card title="Leave request">
      <div className="grid">
        <Field label="Type">
          <select
            value={f.leaveTypeId}
            onChange={(e) => setF({ ...f, leaveTypeId: e.target.value })}
          >
            <option value="">–</option>
            {types?.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="From">
          <input
            type="date"
            value={f.startDate}
            onChange={(e) =>
              setF({ ...f, startDate: e.target.value, endDate: f.endDate || e.target.value })
            }
          />
        </Field>
        <Field label="To">
          <input
            type="date"
            value={f.endDate}
            onChange={(e) => setF({ ...f, endDate: e.target.value })}
          />
        </Field>
        <Field label="Half day">
          <input
            type="checkbox"
            checked={f.halfDay}
            onChange={(e) => setF({ ...f, halfDay: e.target.checked })}
          />
        </Field>
        <Field label="Reason" wide>
          <input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.leaveTypeId || !f.startDate}
          onClick={() =>
            action.run(async () => {
              await post('/hr/leave', { ...f, employeeId, reason: f.reason || null, submit: true });
              onDone();
            })
          }
        >
          Submit for approval
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </Card>
  );
}

function ClaimsBox({ employeeId }: { employeeId: string }) {
  const self = true;
  const list = useApi<ClaimRow[]>(`/hr/claims?employeeId=${employeeId}`);
  const [adding, setAdding] = useState(false);
  return (
    <Card
      title="Expense claims"
      actions={self && <button onClick={() => setAdding(true)}>New claim</button>}
    >
      <ErrorText error={list.error} />
      {adding && (
        <NewClaim
          onDone={() => {
            setAdding(false);
            void list.reload();
          }}
        />
      )}
      <ClaimTable rows={list.data} />
    </Card>
  );
}

function ClaimTable({ rows }: { rows: ClaimRow[] | null }) {
  return (
    <table>
      <thead>
        <tr>
          <th>No.</th>
          <th>Employee</th>
          <th>Title</th>
          <th>Date</th>
          <th>Paid via</th>
          <th>Status</th>
          <th className="num">Total</th>
        </tr>
      </thead>
      <tbody>
        {rows?.map((c) => (
          <tr key={c.id} className="click" onClick={() => go(`/hr-claims/${c.id}`)}>
            <td>{c.number}</td>
            <td>{c.employee_name ?? ''}</td>
            <td>{c.title}</td>
            <td>{date(c.claim_date)}</td>
            <td>{labelOf(c.pay_via)}</td>
            <td>
              <Status value={c.status} />
            </td>
            <td className="num">{money(c.total)}</td>
          </tr>
        ))}
        {rows?.length === 0 && (
          <tr>
            <td colSpan={7} className="muted">
              No claims.
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

const CATEGORIES = [
  'travel',
  'accommodation',
  'meals',
  'fuel',
  'telecom',
  'office',
  'site_expenses',
  'training',
  'visa_fees',
  'other',
];

function NewClaim({ onDone }: { onDone: () => void }) {
  const [title, setTitle] = useState('');
  const [payVia, setPayVia] = useState('payroll');
  const [lines, setLines] = useState([
    { expenseDate: '', category: 'travel', description: '', amount: '', vatAmount: '' },
  ]);
  const action = useAction();
  const set = (i: number, k: string, v: string) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  return (
    <Card title="New expense claim">
      <div className="grid">
        <Field label="Title" wide>
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Reimburse through">
          <select value={payVia} onChange={(e) => setPayVia(e.target.value)}>
            <option value="payroll">Next payroll</option>
            <option value="finance">Bank transfer by finance</option>
          </select>
        </Field>
      </div>
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Category</th>
            <th>Description</th>
            <th>Amount incl. VAT</th>
            <th>of which VAT</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td>
                <input
                  type="date"
                  value={l.expenseDate}
                  onChange={(e) => set(i, 'expenseDate', e.target.value)}
                />
              </td>
              <td>
                <select value={l.category} onChange={(e) => set(i, 'category', e.target.value)}>
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {labelOf(c)}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input
                  value={l.description}
                  onChange={(e) => set(i, 'description', e.target.value)}
                />
              </td>
              <td>
                <input
                  value={l.amount}
                  inputMode="decimal"
                  onChange={(e) => set(i, 'amount', e.target.value)}
                />
              </td>
              <td>
                <input
                  value={l.vatAmount}
                  inputMode="decimal"
                  onChange={(e) => set(i, 'vatAmount', e.target.value)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          onClick={() =>
            setLines([
              ...lines,
              { expenseDate: '', category: 'other', description: '', amount: '', vatAmount: '' },
            ])
          }
        >
          Add line
        </button>
        <button
          className="primary"
          disabled={action.busy || !title}
          onClick={() =>
            action.run(async () => {
              const c = await post<{ id: string }>('/hr/claims', {
                title,
                payVia,
                lines: lines.map((l) => ({ ...l, vatAmount: l.vatAmount || undefined })),
              });
              await post(`/hr/claims/${c.id}/submit`);
              onDone();
            })
          }
        >
          Submit for approval
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </Card>
  );
}

export function ClaimPage({ id, canPost }: { id: string; canPost: boolean }) {
  const c = useApi<
    ClaimRow & {
      lines: {
        id: string;
        expense_date: string;
        category: string;
        description: string;
        amount: string;
        vat_amount: string;
      }[];
      approval: ApprovalSummary | null;
      employee_name: string;
    }
  >(`/hr/claims/${id}`);
  const action = useAction();
  if (!c.data) return <ErrorText error={c.error} />;
  const d = c.data;
  return (
    <section>
      <div className="toolbar">
        <h2>
          {d.number}: {d.title}
        </h2>
        <Status value={d.status} />
        <span className="grow" />
        {canPost && d.status === 'approved' && (
          <button
            className="primary"
            disabled={action.busy}
            onClick={() => action.run(() => post(`/hr/claims/${id}/post`).then(c.reload))}
          >
            Post to ledger
          </button>
        )}
        {canPost && d.status === 'posted' && d.pay_via === 'finance' && (
          <button
            disabled={action.busy}
            onClick={() => action.run(() => post(`/hr/claims/${id}/pay`).then(c.reload))}
          >
            Record payment
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      <Card title={`${d.employee_name} · ${money(d.total, 'AED')}`}>
        <table>
          <tbody>
            {d.lines.map((l) => (
              <tr key={l.id}>
                <td>{date(l.expense_date)}</td>
                <td>{labelOf(l.category)}</td>
                <td>{l.description}</td>
                <td className="num">{money(l.amount)}</td>
                <td className="num muted">VAT {money(l.vat_amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <ApprovalCard approval={d.approval} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// HR desk
// ---------------------------------------------------------------------------

export function EmployeeList({ canCreate }: { canCreate: boolean }) {
  const [adding, setAdding] = useState(false);
  const { data, error } = useApi<EmployeeRow[]>('/hr/employees');
  const expiring = useApi<{
    documents: {
      id: string;
      employee_id: string;
      employee_no: string;
      employee_name: string;
      doc_type: string;
      expiry_date: string;
      expired: boolean;
    }[];
  }>('/hr/employees/expiring-documents').data;
  const columns: Column<EmployeeRow>[] = [
    { key: 'no', label: t('No.'), value: (e) => e.employee_no },
    {
      key: 'name',
      label: t('Name'),
      value: (e) => name(e),
      render: (e) => <strong>{name(e)}</strong>,
    },
    { key: 'title', label: t('Job title'), value: (e) => e.job_title ?? '' },
    {
      key: 'department',
      label: t('Department'),
      value: (e) => e.department_name ?? '',
      facet: true,
    },
    { key: 'manager', label: t('Manager'), value: (e) => e.manager_name ?? '', facet: true },
    {
      key: 'grade',
      label: t('Grade'),
      value: (e) => e.grade_code ?? '',
      facet: true,
      hidden: true,
    },
    {
      key: 'joined',
      label: t('Joined'),
      value: (e) => e.join_date,
      kind: 'date',
      render: (e) => date(e.join_date),
    },
    {
      key: 'status',
      label: t('Status'),
      value: (e) => e.status,
      kind: 'status',
      facet: true,
      render: (e) => <Status value={e.status} />,
    },
  ];
  return (
    <DataTable
      listKey="employees"
      title={t('Employees')}
      rows={data}
      error={error}
      columns={columns}
      rowKey={(e) => e.id}
      onOpen={(e) => go(`/employees/${e.id}`)}
      userId={currentUserId() ?? undefined}
      presets={[
        {
          name: 'Current staff',
          state: { filters: { status: ['probation', 'active', 'notice'] } },
        },
        { name: 'On probation', state: { filters: { status: ['probation'] } } },
        { name: 'By department', state: { group: 'department' } },
      ]}
      empty={t('No employees yet.')}
      actions={
        canCreate && (
          <button className="primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> {t('New employee')}
          </button>
        )
      }
      intro={
        <>
          {adding && <NewEmployee onCancel={() => setAdding(false)} />}
          {!!expiring?.documents.length && (
            <Card title={t('Documents expiring soon')}>
              <ul>
                {expiring.documents.map((d) => (
                  <li key={d.id}>
                    <Link to={`/employees/${d.employee_id}`}>
                      {d.employee_no} {d.employee_name}
                    </Link>
                    : {labelOf(d.doc_type)} {d.expired ? 'expired' : 'expires'}{' '}
                    {date(d.expiry_date)}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      }
    />
  );
}

function NewEmployee({ onCancel }: { onCancel: () => void }) {
  const [f, setF] = useState({
    firstName: '',
    lastName: '',
    joinDate: '',
    jobTitle: '',
    workEmail: '',
  });
  const action = useAction();
  return (
    <Card title="New employee">
      <div className="grid">
        <Field label="First name">
          <input value={f.firstName} onChange={(e) => setF({ ...f, firstName: e.target.value })} />
        </Field>
        <Field label="Last name">
          <input value={f.lastName} onChange={(e) => setF({ ...f, lastName: e.target.value })} />
        </Field>
        <Field label="Joining date">
          <input
            type="date"
            value={f.joinDate}
            onChange={(e) => setF({ ...f, joinDate: e.target.value })}
          />
        </Field>
        <Field label="Job title">
          <input value={f.jobTitle} onChange={(e) => setF({ ...f, jobTitle: e.target.value })} />
        </Field>
        <Field label="Work email">
          <input value={f.workEmail} onChange={(e) => setF({ ...f, workEmail: e.target.value })} />
        </Field>
      </div>
      <p className="muted">
        Salary and bank details are set on the record by someone with salary rights.
      </p>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.firstName || !f.lastName || !f.joinDate}
          onClick={() =>
            action.run(async () => {
              const e = await post<{ id: string }>('/hr/employees', {
                ...f,
                jobTitle: f.jobTitle || null,
                workEmail: f.workEmail || null,
              });
              go(`/employees/${e.id}`);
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

export function EmployeePage({
  id,
  canManage,
  canSalary,
}: {
  id: string;
  canManage: boolean;
  canSalary: boolean;
}) {
  const e = useApi<Employee>(`/hr/employees/${id}`);
  const [edit, setEdit] = useState<'salary' | 'bank' | 'notice' | 'doc' | null>(null);
  if (!e.data) return <ErrorText error={e.error} />;
  const d = e.data;
  return (
    <section>
      <div className="toolbar">
        <h2>
          {d.employee_no} {name(d)}
        </h2>
        <Status value={d.status} />
        <span className="grow" />
        {canSalary && <button onClick={() => setEdit('salary')}>Change salary</button>}
        {canSalary && <button onClick={() => setEdit('bank')}>Bank / WPS</button>}
        {canManage && <button onClick={() => setEdit('doc')}>Add document</button>}
        {canManage && d.status !== 'terminated' && (
          <button onClick={() => setEdit('notice')}>Record notice</button>
        )}
      </div>
      {edit && (
        <EmployeeEdit
          id={id}
          kind={edit}
          onDone={() => {
            setEdit(null);
            void e.reload();
          }}
        />
      )}
      <div className="cols">
        <Card title="Job">
          <dl>
            <dt>Job title</dt>
            <dd>{d.job_title ?? '–'}</dd>
            <dt>Manager</dt>
            <dd>{d.manager_name ?? '–'}</dd>
            <dt>Joined</dt>
            <dd>{date(d.join_date)}</dd>
            <dt>Probation ends</dt>
            <dd>{date(d.probation_end)}</dd>
            <dt>Contract</dt>
            <dd>{labelOf(d.contract_type)}</dd>
            {d.last_working_day && (
              <>
                <dt>Last working day</dt>
                <dd>{date(d.last_working_day)}</dd>
              </>
            )}
          </dl>
        </Card>
        <Card title="Pay">
          {d.basic_salary === null ? (
            <p className="muted">Salary is visible to HR and payroll only.</p>
          ) : (
            <dl>
              <dt>Basic</dt>
              <dd>{money(d.basic_salary, 'AED')}</dd>
              <dt>Housing</dt>
              <dd>{money(d.housing_allowance)}</dd>
              <dt>Transport</dt>
              <dd>{money(d.transport_allowance)}</dd>
              <dt>Other</dt>
              <dd>{money(d.other_allowance)}</dd>
              <dt>Paid by</dt>
              <dd>
                {labelOf(d.payment_method)} {d.iban ?? ''}
              </dd>
            </dl>
          )}
        </Card>
        <Card title="Personal (PDPL)">
          {d.date_of_birth === null && d.home_address === null ? (
            <p className="muted">Personal data is visible to HR only. Each view is logged.</p>
          ) : (
            <dl>
              <dt>Date of birth</dt>
              <dd>{date(d.date_of_birth)}</dd>
              <dt>Nationality</dt>
              <dd>{d.nationality ?? '–'}</dd>
              <dt>Address</dt>
              <dd>{d.home_address ?? '–'}</dd>
              <dt>Emergency contact</dt>
              <dd>{d.emergency_contact ?? '–'}</dd>
            </dl>
          )}
        </Card>
      </div>
      <Card title="Documents">
        <table>
          <tbody>
            {d.documents.map((x) => (
              <tr key={x.id}>
                <td>{labelOf(x.doc_type)}</td>
                <td>{x.number ?? '–'}</td>
                <td>expires {date(x.expiry_date)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {d.salary_history && (
        <Card title="Salary history">
          <table>
            <tbody>
              {d.salary_history.map((h, i) => (
                <tr key={i}>
                  <td>{date(h.effective_date)}</td>
                  <td className="num">{money(h.basic_salary)}</td>
                  <td className="num">
                    {money(
                      Number(h.housing_allowance) +
                        Number(h.transport_allowance) +
                        Number(h.other_allowance),
                    )}
                  </td>
                  <td>{h.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <LeaveBox employeeId={id} />
    </section>
  );
}

function EmployeeEdit({
  id,
  kind,
  onDone,
}: {
  id: string;
  kind: 'salary' | 'bank' | 'notice' | 'doc';
  onDone: () => void;
}) {
  const [f, setF] = useState<Record<string, string>>({});
  const action = useAction();
  const field = (k: string, label: string, type = 'text') => (
    <Field label={label} key={k}>
      <input type={type} value={f[k] ?? ''} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
    </Field>
  );
  const forms = {
    salary: {
      title: 'Change salary',
      fields: [
        field('effectiveDate', 'Effective from', 'date'),
        field('basicSalary', 'Basic'),
        field('housingAllowance', 'Housing'),
        field('transportAllowance', 'Transport'),
        field('otherAllowance', 'Other'),
        field('reason', 'Reason'),
      ],
      submit: () =>
        post(
          `/hr/employees/${id}/salary`,
          Object.fromEntries(Object.entries(f).filter(([, v]) => v)),
        ),
    },
    bank: {
      title: 'Bank and WPS details',
      fields: [
        field('paymentMethod', 'Method (wps_bank, wps_exchange, cash, non_wps)'),
        field('bankName', 'Bank'),
        field('iban', 'IBAN'),
        field('wpsRoutingCode', 'Routing code (9 digits)'),
        field('molPersonId', 'MOHRE person id (14 digits)'),
      ],
      submit: () =>
        post(`/hr/employees/${id}/bank`, {
          paymentMethod: f.paymentMethod || 'wps_bank',
          bankName: f.bankName || null,
          iban: f.iban || null,
          wpsRoutingCode: f.wpsRoutingCode || null,
          molPersonId: f.molPersonId || null,
        }),
    },
    notice: {
      title: 'Record notice',
      fields: [
        field('lastWorkingDay', 'Last working day', 'date'),
        field(
          'exitReason',
          'Reason (resignation, termination, end_of_contract, retirement, other)',
        ),
      ],
      submit: () =>
        post(`/hr/employees/${id}/notice`, {
          lastWorkingDay: f.lastWorkingDay,
          exitReason: f.exitReason || 'resignation',
        }),
    },
    doc: {
      title: 'Add document',
      fields: [
        field('docType', 'Type (passport, visa, emirates_id, labour_card, medical_insurance...)'),
        field('number', 'Number'),
        field('expiryDate', 'Expiry', 'date'),
      ],
      submit: () =>
        post(`/hr/employees/${id}/documents`, {
          docType: f.docType || 'other',
          number: f.number || null,
          expiryDate: f.expiryDate || null,
        }),
    },
  }[kind];
  return (
    <Card title={forms.title}>
      <div className="grid">{forms.fields}</div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy}
          onClick={() => action.run(() => forms.submit().then(onDone))}
        >
          Save
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </Card>
  );
}

export function LeaveDesk() {
  const [status, setStatus] = useState('pending_approval');
  const list = useApi<LeaveRow[]>(`/hr/leave?${status ? `status=${status}` : ''}`);
  const claims = useApi<ClaimRow[]>('/hr/claims?status=approved');
  return (
    <section>
      <div className="toolbar">
        <h2>Leave and claims</h2>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All leave</option>
          {['pending_approval', 'approved', 'rejected', 'cancelled'].map((s) => (
            <option key={s} value={s}>
              {labelOf(s)}
            </option>
          ))}
        </select>
      </div>
      <ErrorText error={list.error} />
      <LeaveTable rows={list.data} onChange={list.reload} />
      <Card title="Approved claims waiting to be posted">
        <ClaimTable rows={claims.data} />
      </Card>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Payroll
// ---------------------------------------------------------------------------

export function PayrollList({ canManage }: { canManage: boolean }) {
  const list = useApi<RunRow[]>('/hr/payroll');
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const [f, setF] = useState({ year: prev.getFullYear(), month: prev.getMonth() + 1 });
  const action = useAction();
  return (
    <section>
      <div className="toolbar">
        <h2>Payroll</h2>
        <span className="grow" />
        {canManage && (
          <>
            <input
              type="number"
              value={f.month}
              min={1}
              max={12}
              onChange={(e) => setF({ ...f, month: Number(e.target.value) })}
              style={{ width: 60 }}
            />
            <input
              type="number"
              value={f.year}
              onChange={(e) => setF({ ...f, year: Number(e.target.value) })}
              style={{ width: 80 }}
            />
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  const r = await post<{ id: string }>('/hr/payroll', f);
                  go(`/payroll/${r.id}`);
                })
              }
            >
              Prepare payroll
            </button>
          </>
        )}
      </div>
      <ErrorText error={list.error ?? action.error} />
      <table>
        <thead>
          <tr>
            <th>Run</th>
            <th>Month</th>
            <th>Status</th>
            <th className="num">Employees</th>
            <th className="num">Gross</th>
            <th className="num">Net</th>
            <th className="num">EOSB accrual</th>
            <th className="num">Leave accrual</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((r) => (
            <tr key={r.id} className="click" onClick={() => go(`/payroll/${r.id}`)}>
              <td>{r.number}</td>
              <td>{month(r)}</td>
              <td>
                <Status value={r.status} />
              </td>
              <td className="num">{r.employee_count}</td>
              <td className="num">{money(r.gross_total)}</td>
              <td className="num">{money(r.net_total)}</td>
              <td className="num">{money(r.gratuity_accrual)}</td>
              <td className="num">{money(r.leave_accrual)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function PayrollPage({
  id,
  canManage,
  canPay,
}: {
  id: string;
  canManage: boolean;
  canPay: boolean;
}) {
  const r = useApi<Run>(`/hr/payroll/${id}`);
  const action = useAction();
  const [csv, setCsv] = useState('');
  const [sif, setSif] = useState<{ fileName: string; content: string } | null>(null);
  if (!r.data) return <ErrorText error={r.error} />;
  const d = r.data;
  const act = (path: string, body: object = {}) =>
    action.run(() => post(`/hr/payroll/${id}/${path}`, body).then(r.reload));
  return (
    <section>
      <div className="toolbar">
        <h2>
          {d.number}: payroll {month(d)}
        </h2>
        <Status value={d.status} />
        <span className="grow" />
        {canManage && d.status === 'draft' && (
          <button onClick={() => act('calculate')}>Recalculate</button>
        )}
        {canManage && d.status === 'draft' && (
          <button
            onClick={() =>
              action.run(async () => {
                const res = await fetch(`/api/v1/hr/payroll/${id}/inputs.csv`, {
                  headers: await authHeaders(),
                });
                const url = URL.createObjectURL(await res.blob());
                const a = document.createElement('a');
                a.href = url;
                a.download = `${d.number}-inputs.csv`;
                a.click();
              })
            }
          >
            Inputs for provider (CSV)
          </button>
        )}
        {canManage && d.status === 'draft' && (
          <button className="primary" disabled={action.busy} onClick={() => act('submit')}>
            Submit for approval
          </button>
        )}
        {canManage && d.status === 'approved' && (
          <button className="primary" disabled={action.busy} onClick={() => act('post')}>
            Post to ledger
          </button>
        )}
        {canManage && ['approved', 'posted', 'paid'].includes(d.status) && (
          <button
            disabled={action.busy}
            onClick={() =>
              action.run(async () =>
                setSif(await post<{ fileName: string; content: string }>(`/hr/payroll/${id}/sif`)),
              )
            }
          >
            WPS file (SIF)
          </button>
        )}
        {canPay && d.status === 'posted' && (
          <button disabled={action.busy} onClick={() => act('pay')}>
            Record salary payment
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      {sif && (
        <Card
          title={sif.fileName}
          actions={
            <button
              onClick={() => {
                const url = URL.createObjectURL(new Blob([sif.content], { type: 'text/plain' }));
                const a = document.createElement('a');
                a.href = url;
                a.download = sif.fileName;
                a.click();
              }}
            >
              Download
            </button>
          }
        >
          <pre className="muted">{sif.content}</pre>
        </Card>
      )}
      <div className="cols">
        <Card title="Totals">
          <dl>
            <dt>Employees</dt>
            <dd>{d.employee_count}</dd>
            <dt>Gross</dt>
            <dd>{money(d.gross_total, 'AED')}</dd>
            <dt>Net pay</dt>
            <dd>{money(d.net_total, 'AED')}</dd>
            <dt>End-of-service accrual</dt>
            <dd>{money(d.gratuity_accrual)}</dd>
            <dt>Leave salary accrual</dt>
            <dd>{money(d.leave_accrual)}</dd>
            {d.journal_number && (
              <>
                <dt>Journal</dt>
                <dd>{d.journal_number}</dd>
              </>
            )}
          </dl>
        </Card>
        <Card title={`Exceptions for the approvers (${d.exceptions.length})`}>
          <ul>
            {d.exceptions.map((x, i) => (
              <li key={i}>
                <strong>{labelOf(x.code.toLowerCase())}</strong> {x.employee_no ?? ''}: {x.message}
              </li>
            ))}
          </ul>
        </Card>
      </div>
      {canManage && d.status === 'draft' && (
        <Card title="Provider results">
          <p className="muted">
            Paste the provider's results as CSV with the columns employee_no, gross, net.
          </p>
          <textarea
            rows={4}
            value={csv}
            onChange={(e) => setCsv(e.target.value)}
            style={{ width: '100%' }}
          />
          <button disabled={!csv || action.busy} onClick={() => act('provider-results', { csv })}>
            Import and compare
          </button>
        </Card>
      )}
      <table>
        <thead>
          <tr>
            <th>Employee</th>
            <th className="num">Days paid</th>
            <th className="num">Unpaid</th>
            <th className="num">Basic</th>
            <th className="num">Gross</th>
            <th className="num">Deductions</th>
            <th className="num">Net</th>
            <th className="num">Provider net</th>
            <th>Difference</th>
          </tr>
        </thead>
        <tbody>
          {d.lines.map((l) => (
            <tr key={l.id}>
              <td>
                {l.employee_no} {l.employee_name}
                {l.is_final_settlement && <div className="muted">Final settlement</div>}
              </td>
              <td className="num">{Number(l.days_paid)}</td>
              <td className="num">{Number(l.unpaid_days)}</td>
              <td className="num">{money(l.basic)}</td>
              <td className="num">{money(l.gross)}</td>
              <td className="num">{money(l.total_deductions)}</td>
              <td className="num">{money(l.net)}</td>
              <td className="num">{money(l.provider_net)}</td>
              <td>
                {l.variance && Number(l.variance) !== 0 && (
                  <>
                    {money(l.variance)}{' '}
                    {l.variance_note ? (
                      <span className="muted">{l.variance_note}</span>
                    ) : (
                      canManage &&
                      d.status === 'draft' && (
                        <button
                          onClick={() => {
                            const note = window.prompt('Explain the difference');
                            if (note) void act(`lines/${l.id}/variance-note`, { note });
                          }}
                        >
                          Explain
                        </button>
                      )
                    )}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ApprovalCard
        approval={d.approval}
        note="People who changed salaries or bank details of employees in this run cannot approve it."
      />
    </section>
  );
}

export function HrSettingsPage({ canManage }: { canManage: boolean }) {
  const s = useApi<Record<string, unknown>>('/hr/settings');
  const types = useApi<LeaveType[]>('/hr/leave-types');
  const [f, setF] = useState<Record<string, string>>({});
  const action = useAction();
  if (!s.data) return <ErrorText error={s.error} />;
  const keys = [
    'hours_per_day',
    'daily_rate_divisor',
    'ot_rate_normal',
    'ot_rate_night',
    'ot_rate_rest_day',
    'payroll_mode',
    'provider_tolerance',
    'leave_accrual_basis',
    'wps_employer_id',
    'wps_bank_routing',
    'document_alert_days',
    'retention_years_after_exit',
  ];
  const ints = new Set(['document_alert_days', 'retention_years_after_exit']);
  return (
    <section>
      <h2>HR settings</h2>
      <Card title="Rules">
        <div className="grid">
          {keys.map((k) => (
            <Field key={k} label={labelOf(k)}>
              <input
                disabled={!canManage}
                value={f[k] ?? String(s.data![k] ?? '')}
                onChange={(e) => setF({ ...f, [k]: e.target.value })}
              />
            </Field>
          ))}
        </div>
        <ErrorText error={action.error} />
        {canManage && (
          <button
            className="primary"
            disabled={action.busy || !Object.keys(f).length}
            onClick={() =>
              action.run(async () => {
                await api('/hr/settings', {
                  method: 'PATCH',
                  body: JSON.stringify(
                    Object.fromEntries(
                      Object.entries(f).map(([k, v]) => [
                        k,
                        ints.has(k) ? Number(v) : v === '' ? null : v,
                      ]),
                    ),
                  ),
                });
                setF({});
                await s.reload();
              })
            }
          >
            Save
          </button>
        )}
      </Card>
      <Card title="Leave types (UAE labour law starter)">
        <table>
          <tbody>
            {types.data?.map((t) => (
              <tr key={t.id}>
                <td>{t.code}</td>
                <td>{t.name}</td>
                <td>{labelOf(t.accrual)}</td>
                <td className="num">{Number(t.days_per_year)} days</td>
                <td>{labelOf(t.day_basis)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
