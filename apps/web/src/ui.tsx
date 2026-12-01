import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, currentCompany, authHeaders } from './api';
import { t } from './i18n';

/** Load data from the API, with reload and error state. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!path) return;
    try {
      setData(await api<T>(path));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [path]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, setData, error, setError, reload };
}

/** Run an action, keep its error, and report whether it is running. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError((e as Error).message);
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

export const money = (v: string | number | null | undefined, currency?: string) =>
  v === null || v === undefined || v === ''
    ? '–'
    : `${currency ? `${currency} ` : ''}${Number(v).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;

export const pct = (v: string | number | null | undefined) =>
  v === null || v === undefined ? '–' : `${Number(v).toFixed(1)}%`;

export const num = (v: string | number | null | undefined) =>
  v === null || v === undefined
    ? ''
    : Number(v).toLocaleString('en-US', { maximumFractionDigits: 6 });

/** Strip trailing zeros of a numeric string for editing ("20.0000" → "20"). */
export const plain = (v: string | null | undefined) =>
  v === null || v === undefined ? '' : String(Number(v));

export const date = (v: string | null | undefined) =>
  v ? new Date(v.length === 10 ? `${v}T00:00:00` : v).toLocaleDateString('en-GB') : '–';

export const labelOf = (s: string) => s.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

export function Status({ value }: { value: string }) {
  return <span className={`status status-${value}`}>{labelOf(value)}</span>;
}

export function ErrorText({ error }: { error: string | null }) {
  return error ? <p className="error">{error}</p> : null;
}

export function Field({
  label,
  children,
  wide,
}: {
  label: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <label className={`field${wide ? ' wide' : ''}`}>
      <span>{label}</span>
      {children}
    </label>
  );
}

export function Card({
  title,
  actions,
  children,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="card">
      {(title || actions) && (
        <div className="card-head">
          {title && <h3>{title}</h3>}
          <span className="grow" />
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

/** Open a PDF from the API (needs the auth header, so it is fetched first). */
export async function openPdf(path: string) {
  const res = await fetch(`/api/v1${path}`, { headers: await authHeaders() });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.message ?? `Could not open the PDF (${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export const hasCompany = () => !!currentCompany();

export function go(path: string) {
  window.location.hash = path;
}

export function Link({ to, children }: { to: string; children: ReactNode }) {
  // "← Quotations" becomes a back link: the arrow is drawn by CSS so that it
  // points the right way in Arabic, and the label is translated.
  if (typeof children === 'string' && children.startsWith('← ')) {
    return (
      <a href={`#${to}`} className="back">
        {t(children.slice(2))}
      </a>
    );
  }
  return <a href={`#${to}`}>{children}</a>;
}

export interface ApprovalSummary {
  id: string;
  status: string;
  amount?: string | null;
  currency?: string | null;
  document_revision?: number;
  material_hash?: string;
  submitted_at?: string;
  distinct_approvers?: boolean;
  steps: {
    name: string;
    status: string;
    acted_by_name: string | null;
    acted_at: string | null;
    comment: string | null;
    approver_role_name: string | null;
    approver_user_name: string | null;
    due_at?: string | null;
  }[];
}

const dateTime = (v: string | null | undefined) =>
  v
    ? new Date(v).toLocaleString(document.documentElement.lang === 'ar' ? 'ar-AE' : 'en-GB', {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '';

/**
 * Approval trail of a document: who submitted, who approved, who is next,
 * and the controls that apply. The engine enforces the controls; this only
 * shows them.
 */
export function ApprovalCard({
  approval,
  note,
}: {
  approval: ApprovalSummary | null | undefined;
  note?: ReactNode;
}) {
  if (!approval) return null;
  const done = (st: string) => st === 'approved' || st === 'skipped';
  const mark = (st: string) =>
    st === 'approved' ? (
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="m5 12 5 5 9-10" />
      </svg>
    ) : st === 'rejected' || st === 'returned' ? (
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M6 6l12 12M18 6 6 18" />
      </svg>
    ) : null;
  return (
    <Card title={t('Approval trail')} actions={<Status value={approval.status} />}>
      <ol className="trail">
        {approval.submitted_at && (
          <li>
            <div className="rail">
              <span className="dot approved">{mark('approved')}</span>
              <span className="line done" />
            </div>
            <div className="body">
              <b>{t('Submitted')}</b>
              <span className="muted">{dateTime(approval.submitted_at)}</span>
            </div>
          </li>
        )}
        {approval.steps.map((s, i) => (
          <li key={i}>
            <div className="rail">
              <span className={`dot ${s.status}`}>{mark(s.status)}</span>
              {i < approval.steps.length - 1 && (
                <span className={`line${done(s.status) ? ' done' : ''}`} />
              )}
            </div>
            <div className="body">
              <b>
                {s.name} <span className="muted">· {t(s.status)}</span>
              </b>
              <span className="muted">
                {s.acted_by_name
                  ? `${s.acted_by_name}, ${dateTime(s.acted_at)}`
                  : `${s.status === 'pending' ? `${t('Waiting for')} ` : ''}${s.approver_user_name ?? s.approver_role_name ?? ''}`}
                {s.status === 'pending' && s.due_at
                  ? ` · ${t('Due {when}', { when: dateTime(s.due_at) })}`
                  : ''}
              </span>
              {s.comment && <div className="comment">“{s.comment}”</div>}
            </div>
          </li>
        ))}
      </ol>
      <ul className="checks">
        {approval.document_revision !== undefined && (
          <li>
            <b className="ok">✓</b>{' '}
            {t('Bound to revision {rev}: editing price, quantity or terms starts approval again.', {
              rev: approval.document_revision,
            })}
            {approval.material_hash && (
              <span className="muted" title={approval.material_hash}>
                {' '}
                ({approval.material_hash.slice(0, 8)})
              </span>
            )}
          </li>
        )}
        {approval.distinct_approvers !== false && (
          <li>
            <b className="ok">✓</b> {t('One person approves one level only.')}
          </li>
        )}
        <li>
          <b className="ok">✓</b> {t('Every action is written to the audit trail.')}
        </li>
      </ul>
      {note && <p className="muted">{note}</p>}
    </Card>
  );
}

export interface ProductOption {
  id: string;
  sku: string;
  name: string;
  uom: string;
  tracking?: 'none' | 'lot' | 'serial';
}

/** Active products for pickers. */
export function useProducts(enabled = true) {
  return useApi<ProductOption[]>(enabled ? '/products?status=active' : null).data ?? [];
}

export interface Location {
  id: string;
  code: string;
  name: string | null;
  kind: string;
  barcode: string;
  is_active: boolean;
  zone: string | null;
  rack: string | null;
  shelf: string | null;
  bin: string | null;
}
export interface Warehouse {
  id: string;
  code: string;
  name: string;
  is_active: boolean;
  location_count?: number;
  locations?: Location[];
}

/** Warehouses, each with its locations (for location pickers). */
export function useWarehouses() {
  const list = useApi<Warehouse[]>('/warehouses').data;
  const [full, setFull] = useState<Warehouse[]>([]);
  useEffect(() => {
    if (!list) return;
    void Promise.all(list.map((w) => api<Warehouse>(`/warehouses/${w.id}`))).then(setFull);
  }, [list]);
  return full;
}

export const post = <T,>(path: string, body: object = {}) =>
  api<T>(path, { method: 'POST', body: JSON.stringify(body) });
