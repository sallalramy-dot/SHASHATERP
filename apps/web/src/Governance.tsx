import { useState } from 'react';
import { api } from './api';
import {
  Card,
  date,
  ErrorText,
  Field,
  go,
  labelOf,
  Link,
  post,
  Status,
  useAction,
  useApi,
} from './ui';

interface Conflict {
  code: string;
  name: string;
  severity: 'block' | 'warn';
  risk?: string;
  exception?: { expires_on: string } | null;
}

const today = () => new Date().toISOString().slice(0, 10);
const dt = (v: string | null) =>
  v ? new Date(v).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '–';

/** The control report: what changed in the key controls, and what is out of line today. */
export function ControlReport() {
  const [from, setFrom] = useState(`${today().slice(0, 7)}-01`);
  const [to, setTo] = useState(today());
  const r = useApi<{
    controls: { area: string; control: string; count: number }[];
    exceptions: {
      sod_conflicts: number;
      sod_unresolved_blocking: number;
      overdue_approvals: {
        document_type: string;
        document_number: string | null;
        title: string;
        step: string;
        due_at: string;
        escalated_at: string | null;
      }[];
      documents_expiring_30_days: { employee_no: string; doc_type: string; expiry_date: string }[];
      out_of_calibration: { code: string; name: string; calibration_due: string | null }[];
      sla_breached_open: { number: string; priority: string; subject: string }[];
      self_approvals: { document_type: string; document_number: string | null }[];
      supplier_bank_unverified: {
        code: string;
        name: string;
        bank_changed_at: string;
        changed_by_name: string | null;
      }[];
    };
    scheduled_jobs: { job: string; last_run: string; failures: string }[];
  }>(`/governance/control-report?from=${from}&to=${to}`);
  const d = r.data;
  return (
    <section>
      <div className="toolbar">
        <h2>Control report</h2>
        <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        <span className="grow" />
        <button onClick={() => window.print()}>Print</button>
      </div>
      <ErrorText error={r.error} />
      {d && (
        <>
          <div className="cols">
            <Card title="Needs attention today">
              <dl>
                <dt>Unresolved blocking SoD conflicts</dt>
                <dd className={d.exceptions.sod_unresolved_blocking ? 'error' : ''}>
                  {d.exceptions.sod_unresolved_blocking}
                </dd>
                <dt>All SoD conflicts</dt>
                <dd>{d.exceptions.sod_conflicts}</dd>
                <dt>Overdue approvals</dt>
                <dd className={d.exceptions.overdue_approvals.length ? 'error' : ''}>
                  {d.exceptions.overdue_approvals.length}
                </dd>
                <dt>Self-approvals in period</dt>
                <dd className={d.exceptions.self_approvals.length ? 'error' : ''}>
                  {d.exceptions.self_approvals.length}
                </dd>
                <dt>Supplier bank changes not yet verified</dt>
                <dd className={d.exceptions.supplier_bank_unverified.length ? 'error' : ''}>
                  {d.exceptions.supplier_bank_unverified.length}
                </dd>
                <dt>Employee documents expiring in 30 days</dt>
                <dd>{d.exceptions.documents_expiring_30_days.length}</dd>
                <dt>Equipment out of calibration</dt>
                <dd className={d.exceptions.out_of_calibration.length ? 'error' : ''}>
                  {d.exceptions.out_of_calibration.length}
                </dd>
                <dt>Open tickets past SLA</dt>
                <dd>{d.exceptions.sla_breached_open.length}</dd>
              </dl>
            </Card>
            <Card title="Scheduled controls in period">
              <table>
                <tbody>
                  {d.scheduled_jobs.map((j) => (
                    <tr key={j.job}>
                      <td>{j.job}</td>
                      <td>last {dt(j.last_run)}</td>
                      <td className={Number(j.failures) ? 'error' : 'muted'}>
                        {j.failures} failed
                      </td>
                    </tr>
                  ))}
                  {!d.scheduled_jobs.length && (
                    <tr>
                      <td className="error">No scheduled control ran in this period.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </Card>
          </div>
          <Card title="Control activity (from the audit log)">
            <table>
              <thead>
                <tr>
                  <th>Area</th>
                  <th>Control</th>
                  <th className="num">Events</th>
                </tr>
              </thead>
              <tbody>
                {d.controls.map((c) => (
                  <tr key={c.control}>
                    <td>{c.area}</td>
                    <td>{c.control}</td>
                    <td className="num">{c.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          {!!d.exceptions.overdue_approvals.length && (
            <Card title="Overdue approvals">
              <table>
                <tbody>
                  {d.exceptions.overdue_approvals.map((a, i) => (
                    <tr key={i}>
                      <td>{labelOf(a.document_type)}</td>
                      <td>{a.document_number ?? a.title}</td>
                      <td>{a.step}</td>
                      <td className="error">due {dt(a.due_at)}</td>
                      <td>{a.escalated_at ? `escalated ${dt(a.escalated_at)}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
          {!!d.exceptions.documents_expiring_30_days.length && (
            <Card title="Employee documents expiring">
              <table>
                <tbody>
                  {d.exceptions.documents_expiring_30_days.map((x, i) => (
                    <tr key={i}>
                      <td>{x.employee_no}</td>
                      <td>{labelOf(x.doc_type)}</td>
                      <td>{date(x.expiry_date)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
        </>
      )}
    </section>
  );
}

export function SodPage({ canManage }: { canManage: boolean }) {
  const report = useApi<{
    users: { id: string; display_name: string; email: string; conflicts: Conflict[] }[];
    total_conflicts: number;
    unresolved_blocking: number;
  }>('/governance/sod/report');
  const roles =
    useApi<{ id: string; code: string; name: string; conflicts: Conflict[] }[]>(
      '/governance/sod/roles',
    );
  const rules = useApi<
    {
      id: string;
      code: string;
      name: string;
      risk: string;
      permissions_a: string[];
      permissions_b: string[];
      severity: 'block' | 'warn';
      is_active: boolean;
    }[]
  >('/governance/sod/rules');
  const exceptions = useApi<
    {
      id: string;
      rule_code: string;
      rule_name: string;
      user_name: string;
      approved_by_name: string;
      reason: string;
      compensating_control: string;
      expires_on: string;
    }[]
  >('/governance/sod/exceptions');
  const action = useAction();
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <section>
      <h2>Segregation of duties</h2>
      <p className="muted">
        A rule pairs two sets of permissions that one person should not hold together. A blocking
        rule stops the role from being granted unless a governance manager records a time-limited
        exception with a reason and a mitigating control. A warning rule shows here and on the
        control report.
      </p>
      <ErrorText error={report.error ?? action.error} />
      <Card
        title={`People with conflicts (${report.data?.total_conflicts ?? 0}, ${report.data?.unresolved_blocking ?? 0} blocking without exception)`}
      >
        <table>
          <tbody>
            {report.data?.users.map((u) => (
              <tr key={u.id}>
                <td>
                  {u.display_name}
                  <div className="muted">{u.email}</div>
                </td>
                <td>
                  {u.conflicts.map((c) => (
                    <div key={c.code}>
                      <Status value={c.exception ? 'excepted' : c.severity} /> {c.code} {c.name}
                      {c.exception && (
                        <span className="muted">
                          {' '}
                          (exception to {date(c.exception.expires_on)})
                        </span>
                      )}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {!!roles.data?.length && (
        <Card title="Roles that are a conflict on their own (consider splitting)">
          <table>
            <tbody>
              {roles.data.map((r) => (
                <tr key={r.id}>
                  <td>{r.name}</td>
                  <td>{r.conflicts.map((c) => `${c.code} ${c.name}`).join('; ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <Card title="Active exceptions">
        <table>
          <tbody>
            {exceptions.data?.map((x) => (
              <tr key={x.id}>
                <td>{x.user_name}</td>
                <td>
                  {x.rule_code} {x.rule_name}
                </td>
                <td>
                  {x.reason}
                  <div className="muted">Control: {x.compensating_control}</div>
                </td>
                <td className="muted">by {x.approved_by_name}</td>
                <td>to {date(x.expires_on)}</td>
                <td>
                  {canManage && (
                    <button
                      disabled={action.busy}
                      onClick={() =>
                        action.run(() =>
                          post(`/governance/sod/exceptions/${x.id}/revoke`)
                            .then(exceptions.reload)
                            .then(report.reload),
                        )
                      }
                    >
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {exceptions.data?.length === 0 && (
              <tr>
                <td className="muted">No active exceptions.</td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
      <Card title="Rules">
        <table>
          <thead>
            <tr>
              <th>Code</th>
              <th>Rule</th>
              <th>One side</th>
              <th>Other side</th>
              <th>Severity</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rules.data?.map((r) =>
              editing === r.code ? (
                <tr key={r.id}>
                  <td colSpan={6}>
                    <RuleForm
                      rule={r}
                      onDone={() => {
                        setEditing(null);
                        void rules.reload();
                        void report.reload();
                      }}
                    />
                  </td>
                </tr>
              ) : (
                <tr key={r.id} className={r.is_active ? '' : 'muted'}>
                  <td>{r.code}</td>
                  <td>
                    {r.name}
                    <div className="muted">{r.risk}</div>
                  </td>
                  <td>{r.permissions_a.join(', ')}</td>
                  <td>{r.permissions_b.join(', ')}</td>
                  <td>
                    <Status value={r.is_active ? r.severity : 'inactive'} />
                  </td>
                  <td>{canManage && <button onClick={() => setEditing(r.code)}>Edit</button>}</td>
                </tr>
              ),
            )}
          </tbody>
        </table>
        {canManage && editing === null && <button onClick={() => setEditing('')}>New rule</button>}
        {canManage && editing === '' && (
          <RuleForm
            onDone={() => {
              setEditing(null);
              void rules.reload();
              void report.reload();
            }}
          />
        )}
      </Card>
    </section>
  );
}

function RuleForm({
  rule,
  onDone,
}: {
  rule?: {
    code: string;
    name: string;
    risk: string;
    permissions_a: string[];
    permissions_b: string[];
    severity: 'block' | 'warn';
    is_active: boolean;
  };
  onDone: () => void;
}) {
  const [f, setF] = useState({
    code: rule?.code ?? '',
    name: rule?.name ?? '',
    risk: rule?.risk ?? '',
    a: rule?.permissions_a.join(', ') ?? '',
    b: rule?.permissions_b.join(', ') ?? '',
    severity: rule?.severity ?? 'warn',
    isActive: rule?.is_active ?? true,
  });
  const action = useAction();
  const list = (s: string) => s.split(/[\s,]+/).filter(Boolean);
  return (
    <div>
      <div className="grid">
        <Field label="Code">
          <input
            value={f.code}
            disabled={!!rule}
            onChange={(e) => setF({ ...f, code: e.target.value })}
          />
        </Field>
        <Field label="Name" wide>
          <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="Risk it prevents" wide>
          <input value={f.risk} onChange={(e) => setF({ ...f, risk: e.target.value })} />
        </Field>
        <Field label="Permissions on one side" wide>
          <input value={f.a} onChange={(e) => setF({ ...f, a: e.target.value })} />
        </Field>
        <Field label="Permissions on the other side" wide>
          <input value={f.b} onChange={(e) => setF({ ...f, b: e.target.value })} />
        </Field>
        <Field label="Severity">
          <select
            value={f.severity}
            onChange={(e) => setF({ ...f, severity: e.target.value as 'block' | 'warn' })}
          >
            <option value="warn">Warn</option>
            <option value="block">Block</option>
          </select>
        </Field>
        <Field label="Active">
          <input
            type="checkbox"
            checked={f.isActive}
            onChange={(e) => setF({ ...f, isActive: e.target.checked })}
          />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.code || !f.name}
          onClick={() =>
            action.run(() =>
              api(`/governance/sod/rules/${encodeURIComponent(f.code)}`, {
                method: 'PUT',
                body: JSON.stringify({
                  name: f.name,
                  risk: f.risk,
                  permissionsA: list(f.a),
                  permissionsB: list(f.b),
                  severity: f.severity,
                  isActive: f.isActive,
                }),
              }).then(onDone),
            )
          }
        >
          Save
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </div>
  );
}

export function AccessReviews({ canManage }: { canManage: boolean }) {
  const list = useApi<
    {
      id: string;
      number?: string;
      title: string;
      status: string;
      due_date: string;
      items: string;
      pending: string;
      completed_at: string | null;
    }[]
  >('/governance/access-reviews');
  const [title, setTitle] = useState(`Quarterly access review ${today().slice(0, 7)}`);
  const [due, setDue] = useState(new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10));
  const action = useAction();
  return (
    <section>
      <h2>Access reviews</h2>
      <p className="muted">
        Each line manager confirms or revokes every role their team holds. Revocations take effect
        when a governance manager completes the review.
      </p>
      <ErrorText error={list.error ?? action.error} />
      {canManage && (
        <div className="toolbar">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            style={{ minWidth: 280 }}
          />
          <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
          <button
            className="primary"
            disabled={action.busy}
            onClick={() =>
              action.run(async () =>
                go(
                  `/governance/access-reviews/${(await post<{ id: string }>('/governance/access-reviews', { title, dueDate: due })).id}`,
                ),
              )
            }
          >
            Start review
          </button>
        </div>
      )}
      <table>
        <thead>
          <tr>
            <th>Review</th>
            <th>Due</th>
            <th className="num">Lines</th>
            <th className="num">Pending</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((r) => (
            <tr
              key={r.id}
              className="click"
              onClick={() => go(`/governance/access-reviews/${r.id}`)}
            >
              <td>{r.title}</td>
              <td>{date(r.due_date)}</td>
              <td className="num">{r.items}</td>
              <td className="num">{r.pending}</td>
              <td>
                <Status value={r.status} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

interface ReviewItem {
  id: string;
  user_name: string;
  email: string;
  last_login_at: string | null;
  role_code: string;
  role_name: string;
  role_scope: string;
  reviewer_id: string | null;
  reviewer_name: string | null;
  decision: 'pending' | 'keep' | 'revoke';
  comment: string | null;
}

/** A reviewer sees and decides their own lines; a governance manager sees all and completes. */
export function AccessReviewPage({
  id,
  userId,
  canManage,
  canComplete,
}: {
  id: string;
  userId: string;
  canManage: boolean;
  canComplete: boolean;
}) {
  const r = useApi<{ title: string; status: string; due_date: string; items: ReviewItem[] }>(
    `/governance/access-reviews/${id}`,
  );
  const [choices, setChoices] = useState<
    Record<string, { decision: 'keep' | 'revoke'; comment: string }>
  >({});
  const action = useAction();
  if (!r.data) return <ErrorText error={r.error} />;
  const d = r.data;
  const mine = d.items.filter((i) => i.reviewer_id === userId || (canManage && !i.reviewer_id));
  const shown = canManage ? d.items : mine;
  const open = d.status !== 'completed' && d.status !== 'cancelled';
  const chosen = Object.entries(choices);
  return (
    <section>
      <div className="toolbar">
        <h2>{d.title}</h2>
        <Status value={d.status} />
        <span className="muted">due {date(d.due_date)}</span>
        <span className="grow" />
        {canManage && <Link to="/access-reviews">All reviews</Link>}
        {canComplete && open && (
          <button
            className="primary"
            disabled={action.busy}
            onClick={() =>
              action.run(() => post(`/governance/access-reviews/${id}/complete`).then(r.reload))
            }
          >
            Complete and apply revocations
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      {!shown.length && <p>Nothing for you to review here.</p>}
      <table>
        <thead>
          <tr>
            <th>Person</th>
            <th>Role</th>
            <th>Last sign-in</th>
            <th>Reviewer</th>
            <th>Decision</th>
            <th>Comment</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((i) => {
            const canDecide = open && (i.reviewer_id === userId || (canManage && !i.reviewer_id));
            const c = choices[i.id];
            return (
              <tr key={i.id}>
                <td>
                  {i.user_name}
                  <div className="muted">{i.email}</div>
                </td>
                <td>
                  {i.role_name}
                  {i.role_scope === 'group' && <span className="muted"> (group)</span>}
                </td>
                <td>{i.last_login_at ? date(i.last_login_at) : 'never'}</td>
                <td>{i.reviewer_name ?? 'Governance'}</td>
                <td>
                  {canDecide ? (
                    <select
                      value={c?.decision ?? (i.decision === 'pending' ? '' : i.decision)}
                      onChange={(e) =>
                        setChoices({
                          ...choices,
                          [i.id]: {
                            decision: e.target.value as 'keep' | 'revoke',
                            comment: c?.comment ?? '',
                          },
                        })
                      }
                    >
                      <option value="">–</option>
                      <option value="keep">Keep</option>
                      <option value="revoke">Revoke</option>
                    </select>
                  ) : (
                    <Status value={i.decision} />
                  )}
                </td>
                <td>
                  {canDecide && c ? (
                    <input
                      value={c.comment}
                      onChange={(e) =>
                        setChoices({ ...choices, [i.id]: { ...c, comment: e.target.value } })
                      }
                    />
                  ) : (
                    i.comment
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!!chosen.length && (
        <button
          className="primary"
          disabled={action.busy}
          onClick={() =>
            action.run(() =>
              post(`/governance/access-reviews/${id}/decisions`, {
                decisions: chosen.map(([itemId, x]) => ({
                  itemId,
                  decision: x.decision,
                  comment: x.comment || null,
                })),
              }).then(() => {
                setChoices({});
                return r.reload();
              }),
            )
          }
        >
          Save {chosen.length} decision{chosen.length === 1 ? '' : 's'}
        </button>
      )}
    </section>
  );
}

export function JobsPage({ canManage }: { canManage: boolean }) {
  const j = useApi<{
    jobs: Record<string, { every: string; label: string }>;
    runs: {
      id: string;
      job: string;
      status: string;
      started_at: string;
      finished_at: string | null;
      result: Record<string, unknown>;
      triggered_by_name: string | null;
    }[];
  }>('/governance/jobs');
  const action = useAction();
  return (
    <section>
      <h2>Scheduled controls</h2>
      <p className="muted">
        These run on a schedule when the server has SCHEDULER_ENABLED on. Each run is kept as
        evidence. A governance manager can also run one now.
      </p>
      <ErrorText error={j.error ?? action.error} />
      <table>
        <tbody>
          {j.data &&
            Object.entries(j.data.jobs).map(([code, x]) => {
              const last = j.data!.runs.find((r) => r.job === code);
              return (
                <tr key={code}>
                  <td>
                    {x.label}
                    <div className="muted">{code}</div>
                  </td>
                  <td>{x.every === 'day' ? 'Daily' : 'Every pass'}</td>
                  <td>
                    {last ? (
                      <Status value={last.status} />
                    ) : (
                      <span className="muted">never run</span>
                    )}
                  </td>
                  <td className="muted">{last && dt(last.started_at)}</td>
                  <td>
                    {canManage && (
                      <button
                        disabled={action.busy}
                        onClick={() =>
                          action.run(() => post(`/governance/jobs/${code}/run`).then(j.reload))
                        }
                      >
                        Run now
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
        </tbody>
      </table>
      <Card title="Recent runs">
        <table>
          <tbody>
            {j.data?.runs.map((r) => (
              <tr key={r.id}>
                <td>{dt(r.started_at)}</td>
                <td>{r.job}</td>
                <td>
                  <Status value={r.status} />
                </td>
                <td className="muted">{r.triggered_by_name ?? 'scheduler'}</td>
                <td>
                  <code>{JSON.stringify(r.result)}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
