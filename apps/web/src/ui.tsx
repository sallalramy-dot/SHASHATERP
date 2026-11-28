import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, currentCompany, authHeaders } from './api';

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
  return <a href={`#${to}`}>{children}</a>;
}
