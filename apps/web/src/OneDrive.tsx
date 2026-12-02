import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { ErrorText, Status, date, post, useAction, useApi } from './ui';

export interface OneDriveEvent {
  seq: number;
  at: string;
  kind: 'file' | 'costing';
  path: string;
  number?: string;
  id?: string;
  previous_id?: string | null;
  revision?: number;
  message?: string;
}

/**
 * Calls `onEvent` for each change the ERP picks up from OneDrive (a workbook
 * saved in Excel online, a file added or moved), while the page is open and
 * visible. The server finds changes within seconds; this checks every 4 s.
 */
export function useOneDriveChanges(onEvent: (e: OneDriveEvent) => void) {
  const handler = useRef(onEvent);
  handler.current = onEvent;
  useEffect(() => {
    let since: number | null = null;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === 'visible') {
        try {
          const r = await api<{ seq: number; events: OneDriveEvent[] }>(
            `/onedrive/changes${since === null ? '' : `?since=${since}`}`,
          );
          // A restarted server counts from zero again: start over from its number.
          if (since !== null && r.seq >= since) r.events.forEach((e) => handler.current(e));
          since = r.seq;
        } catch {
          // Offline or signed out: try again on the next tick.
        }
      }
      timer = setTimeout(() => void tick(), 4000);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, []);
}

/** The ERP's own spreadsheet page for a OneDrive workbook. */
/** Workbooks the ERP's spreadsheet opens and Excel can edit through Microsoft Graph (not old .xls). */
export const isSheet = (path: string | null | undefined) => !!path && /\.xls[xm]$/i.test(path);

export const sheetHref = (path: string) => `#/sheet?path=${encodeURIComponent(path)}`;

/**
 * Opens a OneDrive workbook as a real spreadsheet inside the ERP (when its
 * OneDrive path is known), with links to Excel online and the Excel desktop
 * app. Edits made anywhere come back into the ERP by themselves.
 */
export function OpenInExcel({
  webUrl,
  path,
  label = 'Open sheet',
}: {
  webUrl: string;
  path?: string | null;
  label?: string;
}) {
  return (
    <span className="open-excel">
      {isSheet(path) ? (
        <>
          <a className="excel-button" href={sheetHref(path!)}>
            {label}
          </a>{' '}
          <a className="link muted" href={webUrl} target="_blank" rel="noopener noreferrer">
            Excel online
          </a>{' '}
        </>
      ) : (
        <>
          <a className="excel-button" href={webUrl} target="_blank" rel="noopener noreferrer">
            Open in Excel
          </a>{' '}
        </>
      )}
      <a
        className="link muted"
        href={`ms-excel:ofe|u|${webUrl}`}
        title="Open in the Excel desktop app"
      >
        desktop app
      </a>
    </span>
  );
}

interface SyncStatus {
  configured: boolean;
  live_notifications: boolean;
  poll_seconds: number;
  source: {
    id: string;
    folder_url: string;
    name: string;
    web_url: string | null;
    status: 'indexing' | 'live' | 'error' | 'paused';
    last_sync_at: string | null;
    last_change_at: string | null;
    last_error: string | null;
    files: number;
    folders: number;
  } | null;
}

const ago = (iso: string | null) => {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.max(s, 0)} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return date(iso);
};

/** Administration > Data migration: the live link to SHASHAT's OneDrive folder. */
export function OneDriveCard({ canConnect }: { canConnect: boolean }) {
  const st = useApi<SyncStatus>('/onedrive/status');
  const action = useAction();
  const [url, setUrl] = useState('');
  const [, setNow] = useState(0);
  useEffect(() => {
    const i = setInterval(() => {
      setNow(Date.now());
      if (st.data?.source?.status === 'indexing') void st.reload();
    }, 5000);
    return () => clearInterval(i);
  }, [st]);
  useOneDriveChanges(() => void st.reload());
  const s = st.data?.source;
  return (
    <section className="card wide">
      <div className="card-head">
        <h3 className="grow">OneDrive (Microsoft 365)</h3>
        {s && <Status value={s.status === 'live' && s.last_error ? 'retrying' : s.status} />}
      </div>
      <ErrorText error={st.error ?? action.error} />
      {st.data && !st.data.configured && (
        <p className="muted">
          Not connected to Microsoft 365 yet. Add ONEDRIVE_TENANT_ID, ONEDRIVE_CLIENT_ID and
          ONEDRIVE_CLIENT_SECRET (from the &quot;SHASHAT ERP OneDrive&quot; app registration) to the
          API settings and restart it.
        </p>
      )}
      {s && (
        <>
          <p>
            <strong>{s.name}</strong>{' '}
            {s.web_url && (
              <a href={s.web_url} target="_blank" rel="noopener noreferrer">
                open in OneDrive
              </a>
            )}
            <br />
            <span className="muted">
              {s.files.toLocaleString()} files in {s.folders.toLocaleString()} folders · checked{' '}
              {ago(s.last_sync_at)} · last change {ago(s.last_change_at)} ·{' '}
              {st.data!.live_notifications
                ? 'Microsoft notifies the ERP of each change'
                : `checks every ${st.data!.poll_seconds} s`}
            </span>
          </p>
          {s.status === 'indexing' && (
            <p className="muted">
              Listing the folder for the first time. This takes a minute or two.
            </p>
          )}
          {s.last_error && <p className="flag">{s.last_error}</p>}
          <p className="muted">
            Costing workbooks saved in Excel (online or desktop) come back as a new revision of
            their costing sheet within seconds. Project files and originals open straight from
            OneDrive.
          </p>
        </>
      )}
      {st.data?.configured && (
        <div className="toolbar">
          {s && (
            <button
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => st.setData(await post('/onedrive/sync', {})))
              }
            >
              Check now
            </button>
          )}
          {canConnect && (
            <>
              <input
                className="grow"
                placeholder="Paste the OneDrive folder link (Share > Copy link)"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
              <button
                className={s ? '' : 'primary'}
                disabled={!url.trim() || action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await post('/onedrive/connect', { folderUrl: url.trim() });
                    setUrl('');
                    await st.reload();
                  })
                }
              >
                {s ? 'Connect another folder' : 'Connect folder'}
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
