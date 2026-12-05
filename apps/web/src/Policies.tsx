import { useCallback, useEffect, useState } from 'react';
import { api } from './api';

interface DocumentType {
  code: string;
  label: string;
}
interface PolicyStep {
  name: string;
  approver_kind: 'role' | 'user' | 'line_manager';
  approver_role_id: string | null;
  approver_role_name: string | null;
  approver_user_id: string | null;
  approver_user_name: string | null;
  min_amount: string | null;
  below_margin_pct?: string | null;
}
interface Policy {
  id: string;
  document_type: string;
  name: string;
  version: number;
  is_active: boolean;
  distinct_approvers: boolean;
  created_at: string;
  steps: PolicyStep[];
}
interface Options {
  roles: { id: string; name: string }[];
  users: { id: string; display_name: string; job_title: string | null }[];
}
interface DraftStep {
  name: string;
  approverKind: 'role' | 'user' | 'line_manager';
  approverRoleId: string;
  approverUserId: string;
  minAmount: string;
  belowMarginPct: string;
}

const money = (v: string) =>
  Number(v).toLocaleString('en-AE', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

function approverLabel(s: PolicyStep) {
  if (s.approver_kind === 'line_manager') return "Submitter's line manager";
  if (s.approver_kind === 'role') return `Anyone with role ${s.approver_role_name ?? ''}`;
  return s.approver_user_name ?? 'Named user';
}

/**
 * Approval rules: who approves each document type and from which amount.
 * Saving creates a new version; requests already in progress keep the rules
 * they started with.
 */
export function Policies({ canEdit }: { canEdit: boolean }) {
  const [types, setTypes] = useState<DocumentType[]>([]);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [selected, setSelected] = useState<string>('quotation');
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [t, p] = await Promise.all([
        api<DocumentType[]>('/approvals/document-types'),
        api<Policy[]>('/approvals/policies?includeInactive=true'),
      ]);
      setTypes(t);
      setPolicies(p);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void refresh(), [refresh]);

  const versions = policies.filter((p) => p.document_type === selected);
  const active = versions.find((p) => p.is_active);
  const label = types.find((t) => t.code === selected)?.label ?? selected;

  return (
    <section className="policies">
      <aside>
        {types.map((t) => {
          const p = policies.find((x) => x.document_type === t.code && x.is_active);
          return (
            <button
              key={t.code}
              className={t.code === selected ? 'active' : ''}
              onClick={() => {
                setSelected(t.code);
                setEditing(false);
              }}
            >
              {t.label}
              <span className="muted">
                {p ? `${p.steps.length} step${p.steps.length > 1 ? 's' : ''}` : 'Not set'}
              </span>
            </button>
          );
        })}
      </aside>
      <div className="detail">
        <h2>{label} approval</h2>
        {error && <p className="error">{error}</p>}
        {editing ? (
          <PolicyEditor
            documentType={selected}
            current={active}
            onCancel={() => setEditing(false)}
            onSaved={async () => {
              setEditing(false);
              await refresh();
            }}
          />
        ) : (
          <>
            {active ? (
              <>
                <p className="muted">
                  {active.name} · version {active.version} · saved{' '}
                  {new Date(active.created_at).toLocaleString()}
                  {active.distinct_approvers ? ' · one person approves one level only' : ''}
                </p>
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Step</th>
                      <th>Approver</th>
                      <th className="num">Applies from (AED)</th>
                      <th className="num">or margin below</th>
                    </tr>
                  </thead>
                  <tbody>
                    {active.steps.map((s, i) => (
                      <tr key={i}>
                        <td>{i + 1}</td>
                        <td>{s.name}</td>
                        <td>{approverLabel(s)}</td>
                        <td className="num">
                          {s.min_amount ? money(s.min_amount) : s.below_margin_pct ? '–' : 'Always'}
                        </td>
                        <td className="num">
                          {s.below_margin_pct ? `${Number(s.below_margin_pct)} %` : '–'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            ) : (
              <p>
                No approval rule yet. Documents of this type cannot be submitted for approval until
                one is set.
              </p>
            )}
            {canEdit && (
              <button onClick={() => setEditing(true)}>
                {active ? 'Edit rule' : 'Set up rule'}
              </button>
            )}
            {versions.length > 1 && (
              <p className="muted">
                Earlier versions:{' '}
                {versions
                  .filter((v) => !v.is_active)
                  .map((v) => `v${v.version}`)
                  .join(', ')}
                . Requests already in progress keep the version they started with.
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function PolicyEditor({
  documentType,
  current,
  onCancel,
  onSaved,
}: {
  documentType: string;
  current?: Policy;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [options, setOptions] = useState<Options | null>(null);
  const [name, setName] = useState(current?.name ?? '');
  const [distinct, setDistinct] = useState(current?.distinct_approvers ?? true);
  const [steps, setSteps] = useState<DraftStep[]>(
    current?.steps.map((s) => ({
      name: s.name,
      approverKind: s.approver_kind,
      approverRoleId: s.approver_role_id ?? '',
      approverUserId: s.approver_user_id ?? '',
      minAmount: s.min_amount ? String(Number(s.min_amount)) : '',
      belowMarginPct: s.below_margin_pct ? String(Number(s.below_margin_pct)) : '',
    })) ?? [
      {
        name: 'Line manager',
        approverKind: 'line_manager',
        approverRoleId: '',
        approverUserId: '',
        minAmount: '',
        belowMarginPct: '',
      },
    ],
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api<Options>('/approvals/approver-options').then(setOptions, (e) => setError(e.message));
  }, []);

  const update = (i: number, patch: Partial<DraftStep>) =>
    setSteps((all) => all.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, by: number) =>
    setSteps((all) => {
      const next = [...all];
      const [s] = next.splice(i, 1);
      next.splice(i + by, 0, s);
      return next;
    });

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api(`/approvals/policies/${documentType}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: name.trim() || `${documentType} approval`,
          distinctApprovers: distinct,
          steps: steps.map((s) => ({
            name: s.name,
            approverKind: s.approverKind,
            approverRoleId: s.approverKind === 'role' ? s.approverRoleId || null : null,
            approverUserId: s.approverKind === 'user' ? s.approverUserId || null : null,
            minAmount: s.minAmount.trim() === '' ? null : s.minAmount.replace(/,/g, '').trim(),
            belowMarginPct:
              s.belowMarginPct.trim() === '' ? null : s.belowMarginPct.replace('%', '').trim(),
          })),
        }),
      });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="editor">
      <label>
        Rule name{' '}
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Quotation approval"
        />
      </label>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Step name</th>
            <th>Approved by</th>
            <th>Applies from (AED, blank = always)</th>
            <th>or margin below (%)</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {steps.map((s, i) => (
            <tr key={i}>
              <td>{i + 1}</td>
              <td>
                <input value={s.name} onChange={(e) => update(i, { name: e.target.value })} />
              </td>
              <td>
                <select
                  value={s.approverKind}
                  onChange={(e) =>
                    update(i, { approverKind: e.target.value as DraftStep['approverKind'] })
                  }
                >
                  <option value="line_manager">Submitter's line manager</option>
                  <option value="role">Anyone with a role</option>
                  <option value="user">A named person</option>
                </select>
                {s.approverKind === 'role' && (
                  <select
                    value={s.approverRoleId}
                    onChange={(e) => update(i, { approverRoleId: e.target.value })}
                  >
                    <option value="">Choose role…</option>
                    {options?.roles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                )}
                {s.approverKind === 'user' && (
                  <select
                    value={s.approverUserId}
                    onChange={(e) => update(i, { approverUserId: e.target.value })}
                  >
                    <option value="">Choose person…</option>
                    {options?.users.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.display_name}
                        {u.job_title ? ` (${u.job_title})` : ''}
                      </option>
                    ))}
                  </select>
                )}
              </td>
              <td>
                <input
                  inputMode="decimal"
                  value={s.minAmount}
                  placeholder="Always"
                  onChange={(e) => update(i, { minAmount: e.target.value })}
                />
              </td>
              <td>
                <input
                  inputMode="decimal"
                  value={s.belowMarginPct}
                  placeholder="–"
                  title="Also applies when the margin (%) is below this"
                  onChange={(e) => update(i, { belowMarginPct: e.target.value })}
                />
              </td>
              <td className="actions">
                <button disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">
                  ↑
                </button>
                <button
                  disabled={i === steps.length - 1}
                  onClick={() => move(i, 1)}
                  aria-label="Move down"
                >
                  ↓
                </button>
                <button
                  disabled={steps.length === 1}
                  onClick={() => setSteps((all) => all.filter((_, j) => j !== i))}
                >
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button
        onClick={() =>
          setSteps((all) => [
            ...all,
            {
              name: '',
              approverKind: 'role',
              approverRoleId: '',
              approverUserId: '',
              minAmount: '',
              belowMarginPct: '',
            },
          ])
        }
      >
        Add step
      </button>
      <label className="check">
        <input type="checkbox" checked={distinct} onChange={(e) => setDistinct(e.target.checked)} />{' '}
        One person may approve only one level of the same request
      </label>
      <p className="muted">
        Saving creates a new version. Requests already waiting for approval keep the rule they
        started with.
      </p>
      {error && <p className="error">{error}</p>}
      <div className="buttons">
        <button onClick={save} disabled={saving}>
          {saving ? 'Saving…' : 'Save rule'}
        </button>
        <button onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </div>
  );
}
