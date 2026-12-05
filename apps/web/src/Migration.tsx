import { useState } from 'react';
import { api } from './api';
import { OpenFile } from './Legacy';
import { OneDriveCard } from './OneDrive';
import { WorkbookReview } from './QuoteWorkbook';
import { Card, ErrorText, Link, Status, date, labelOf, money, post, useAction, useApi } from './ui';

interface Batch {
  id: string;
  name: string;
  source: string;
  extractor: string | null;
  status: string;
  created_at: string;
  created_by_name: string | null;
  counts: Record<string, number>;
  summary?: Record<string, Record<string, number>>;
}

interface ImportRecord {
  id: string;
  record_type: string;
  reference: string | null;
  data: Record<string, unknown>;
  source_path: string;
  source_locator: string | null;
  confidence: string | null;
  flags: string[];
  status: string;
  review_note: string | null;
  reviewed_by_name: string | null;
  load_error: string | null;
  target_type: string | null;
  target_id: string | null;
}

interface LegacyDocument {
  id: string;
  document_type: string;
  number: string;
  document_date: string | null;
  party_name: string | null;
  customer_id: string | null;
  customer_name: string | null;
  supplier_id: string | null;
  supplier_name: string | null;
  project_ref: string | null;
  currency: string;
  total_amount: string | null;
  source_path: string;
}

const TYPES = [
  'customer',
  'supplier',
  'quotation',
  'customer_po',
  'customer_invoice',
  'supplier_po',
  'costing_sheet',
];
const total = (c: Record<string, number>) => Object.values(c).reduce((a, b) => a + b, 0);

/** Import batches from pre-ERP files: upload, then open one to review it. */
export function MigrationBatches({ canLoad }: { canLoad: boolean }) {
  const batches = useApi<Batch[]>('/migration/batches');
  const action = useAction();

  const upload = async (file: File) => {
    const body = JSON.parse(await file.text());
    const created = await post<{ id: string }>('/migration/batches', body);
    window.location.hash = `/migration/${created.id}`;
  };

  return (
    <section>
      <h2>Data migration</h2>
      <p className="muted">
        Records extracted from SHASHAT&apos;s files before the ERP. Nothing reaches the ERP until
        someone approves it. Customers and suppliers are matched by TRN, then by name. Old
        quotations, POs and invoices go into a read-only archive and do not post to the ledger or
        stock.
      </p>
      <div className="toolbar">
        {canLoad && (
          <label className="button upload">
            Upload batch file (.json)
            <input
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void action.run(() => upload(f));
                e.target.value = '';
              }}
            />
          </label>
        )}
        <Link to="/legacy-documents">Legacy archive</Link>
      </div>
      <OneDriveCard canConnect={canLoad} />
      <WorkbookReview />
      <ErrorText error={batches.error ?? action.error} />
      {batches.data?.length === 0 && <p>No batches yet.</p>}
      <table>
        <thead>
          <tr>
            <th>Batch</th>
            <th>Status</th>
            <th className="num">Records</th>
            <th className="num">To review</th>
            <th className="num">Loaded</th>
            <th>Staged</th>
          </tr>
        </thead>
        <tbody>
          {batches.data?.map((b) => (
            <tr key={b.id}>
              <td>
                <Link to={`/migration/${b.id}`}>
                  <strong>{b.name}</strong>
                </Link>
                <div className="muted">{b.source}</div>
              </td>
              <td>
                <Status value={b.status} />
              </td>
              <td className="num">{total(b.counts)}</td>
              <td className="num">{(b.counts.pending ?? 0) + (b.counts.failed ?? 0)}</td>
              <td className="num">{b.counts.loaded ?? 0}</td>
              <td className="muted">
                {date(b.created_at)} · {b.created_by_name}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** One batch: counts per record type, and the review queue. */
export function MigrationBatchPage({
  id,
  canReview,
  canLoad,
}: {
  id: string;
  canReview: boolean;
  canLoad: boolean;
}) {
  const [status, setStatus] = useState('pending');
  const [type, setType] = useState('');
  const [flagged, setFlagged] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const batch = useApi<Batch>(`/migration/batches/${id}`);
  const qs = new URLSearchParams();
  if (status) qs.set('status', status);
  if (type) qs.set('type', type);
  if (flagged) qs.set('flagged', 'true');
  const records = useApi<ImportRecord[]>(`/migration/batches/${id}/records?${qs}`);
  const action = useAction();
  const [result, setResult] = useState<string | null>(null);

  const reload = () => Promise.all([batch.reload(), records.reload()]);

  const review = (
    r: ImportRecord,
    decision: 'approve' | 'reject',
    data?: Record<string, unknown>,
  ) =>
    action.run(async () => {
      let note: string | null = null;
      if (decision === 'reject' || r.flags.length > 0) {
        note = window.prompt(
          decision === 'reject' ? 'Why is it rejected?' : 'This record has flags. Why is it fine?',
        );
        if (!note) return;
      }
      await post(`/migration/records/${r.id}/review`, { decision, note, data });
      setOpen(null);
      await reload();
    });

  const approveAllClean = () =>
    action.run(async () => {
      const clean = (records.data ?? []).filter((r) => r.status === 'pending' && !r.flags.length);
      if (!window.confirm(`Approve ${clean.length} records with no flags?`)) return;
      for (const r of clean)
        await post(`/migration/records/${r.id}/review`, { decision: 'approve' });
      await reload();
    });

  // A record that failed to load (e.g. a fixed setup problem) is approved again in one go.
  const retryFailed = () =>
    action.run(async () => {
      const failed = await api<ImportRecord[]>(`/migration/batches/${id}/records?status=failed`);
      if (!window.confirm(`Approve ${failed.length} failed records again so they can be retried?`))
        return;
      for (const r of failed)
        await post(`/migration/records/${r.id}/review`, {
          decision: 'approve',
          note: r.flags.length ? 'Retry after a failed load' : undefined,
        });
      await reload();
    });

  const load = () =>
    action.run(async () => {
      if (!window.confirm('Load every approved record into the ERP? This cannot be undone.'))
        return;
      const r = await post<{ loaded: number; linked: number; failed: number }>(
        `/migration/batches/${id}/load`,
      );
      setResult(`${r.loaded} loaded, ${r.linked} matched to existing records, ${r.failed} failed.`);
      await reload();
    });

  const b = batch.data;
  return (
    <section>
      <p>
        <Link to="/migration">Data migration</Link>
      </p>
      <h2>
        {b?.name} {b && <Status value={b.status} />}
      </h2>
      {b && (
        <p className="muted">
          {b.source}
          {b.extractor ? ` · ${b.extractor}` : ''} · staged {date(b.created_at)} by{' '}
          {b.created_by_name}
        </p>
      )}
      <ErrorText error={batch.error ?? records.error ?? action.error} />
      {result && <p className="warning">{result}</p>}
      {b?.summary && (
        <Card
          title="By record type"
          actions={
            b.status === 'staged' && (
              <>
                {canReview && (
                  <button disabled={action.busy} onClick={approveAllClean}>
                    Approve all without flags
                  </button>
                )}
                {canReview && !!b.counts.failed && (
                  <button disabled={action.busy} onClick={retryFailed}>
                    Retry {b.counts.failed} failed
                  </button>
                )}
                {canLoad && (
                  <button
                    className="primary"
                    disabled={action.busy || !b.counts.approved}
                    onClick={load}
                  >
                    Load {b.counts.approved ?? 0} approved
                  </button>
                )}
              </>
            )
          }
        >
          <table>
            <thead>
              <tr>
                <th>Type</th>
                {['pending', 'approved', 'rejected', 'loaded', 'failed'].map((s) => (
                  <th key={s} className="num">
                    {labelOf(s)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {TYPES.filter((t) => b.summary![t]).map((t) => (
                <tr key={t}>
                  <td>{labelOf(t)}</td>
                  {['pending', 'approved', 'rejected', 'loaded', 'failed'].map((s) => (
                    <td key={s} className="num">
                      {b.summary![t][s] ?? ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <div className="toolbar">
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {['pending', 'approved', 'rejected', 'loaded', 'failed'].map((s) => (
            <option key={s} value={s}>
              {labelOf(s)}
            </option>
          ))}
        </select>
        <select value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All types</option>
          {TYPES.map((t) => (
            <option key={t} value={t}>
              {labelOf(t)}
            </option>
          ))}
        </select>
        <label>
          <input type="checkbox" checked={flagged} onChange={(e) => setFlagged(e.target.checked)} />{' '}
          Only flagged
        </label>
      </div>
      <table>
        <thead>
          <tr>
            <th>Record</th>
            <th>Type</th>
            <th className="num">Confidence</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {records.data?.length === 0 && (
            <tr>
              <td colSpan={5} className="muted">
                Nothing here.
              </td>
            </tr>
          )}
          {records.data?.map((r) => (
            <RecordRow
              key={r.id}
              r={r}
              open={open === r.id}
              toggle={() => setOpen(open === r.id ? null : r.id)}
              canReview={canReview && b?.status === 'staged'}
              busy={action.busy}
              review={review}
            />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function RecordRow({
  r,
  open,
  toggle,
  canReview,
  busy,
  review,
}: {
  r: ImportRecord;
  open: boolean;
  toggle: () => void;
  canReview: boolean;
  busy: boolean;
  review: (r: ImportRecord, d: 'approve' | 'reject', data?: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const editable = canReview && r.status !== 'loaded';
  const fields = Object.entries(r.data).filter(([, v]) => v === null || typeof v !== 'object');
  return (
    <>
      <tr className={r.flags.length ? 'flagged' : undefined}>
        <td>
          <button className="link" onClick={toggle}>
            <strong>{r.reference ?? '(no reference)'}</strong>
          </button>
          <div className="muted">
            <OpenFile path={`/migration/records/${r.id}/file`} /> {r.source_path}
          </div>
          {typeof r.data.quotation === 'string' && (
            <div className="muted">
              Project: <strong>{r.data.quotation}</strong>
              {typeof r.data.linked_project === 'string' && ` · ${r.data.linked_project}`}
              {typeof r.data.link_basis === 'string' && ` (${r.data.link_basis})`}
            </div>
          )}
          {r.flags.map((f) => (
            <div key={f} className="flag">
              {f}
            </div>
          ))}
          {r.load_error && <div className="error">{r.load_error}</div>}
        </td>
        <td>{labelOf(r.record_type)}</td>
        <td className="num">{r.confidence ? `${Math.round(Number(r.confidence) * 100)}%` : ''}</td>
        <td>
          <Status value={r.status} />
          {r.review_note && <div className="muted">{r.review_note}</div>}
        </td>
        <td className="actions">
          {editable && r.status !== 'approved' && (
            <button disabled={busy} onClick={() => review(r, 'approve')}>
              Approve
            </button>
          )}
          {editable && r.status !== 'rejected' && (
            <button disabled={busy} onClick={() => review(r, 'reject')}>
              Reject
            </button>
          )}
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5}>
            <div className="grid">
              {fields.map(([k, v]) => (
                <label key={k} className="field">
                  <span>{labelOf(k)}</span>
                  <input
                    value={draft[k] ?? (v === null ? '' : String(v))}
                    disabled={!editable}
                    onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
                  />
                </label>
              ))}
            </div>
            {editable && Object.keys(draft).length > 0 && (
              <button
                className="primary"
                disabled={busy}
                onClick={() => review(r, 'approve', draft)}
              >
                Save corrections and approve
              </button>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

/** Read-only archive of quotations, POs and invoices from before the ERP. */
export function LegacyDocuments() {
  const [type, setType] = useState('');
  const [search, setSearch] = useState('');
  const qs = new URLSearchParams();
  if (type) qs.set('type', type);
  if (search.trim().length > 1) qs.set('search', search.trim());
  const docs = useApi<LegacyDocument[]>(`/migration/legacy-documents?${qs}`);
  return (
    <section>
      <p>
        <Link to="/migration">Data migration</Link>
      </p>
      <h2>Legacy archive</h2>
      <p className="muted">
        Documents from before the ERP, kept for reference and history. They cannot be edited and do
        not post to the ledger or stock. The source column shows the original file.
      </p>
      <div className="toolbar">
        <select value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All documents</option>
          {TYPES.slice(2).map((t) => (
            <option key={t} value={t}>
              {labelOf(t)}
            </option>
          ))}
        </select>
        <input
          placeholder="Search number, party or project"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <ErrorText error={docs.error} />
      <table>
        <thead>
          <tr>
            <th>Number</th>
            <th>Type</th>
            <th>Date</th>
            <th>Party</th>
            <th className="num">Total</th>
            <th>Source file</th>
          </tr>
        </thead>
        <tbody>
          {docs.data?.map((d) => (
            <tr key={d.id}>
              <td>
                <strong>{d.number}</strong>
                {d.project_ref && (
                  <div className="muted">
                    <button className="link" onClick={() => setSearch(d.project_ref!)}>
                      {d.project_ref === d.number
                        ? 'All project documents'
                        : `Project ${d.project_ref}`}
                    </button>
                  </div>
                )}
              </td>
              <td>{labelOf(d.document_type)}</td>
              <td>{date(d.document_date)}</td>
              <td>
                {d.customer_id ? (
                  <Link to={`/customers/${d.customer_id}`}>{d.customer_name}</Link>
                ) : d.supplier_id ? (
                  <Link to={`/suppliers/${d.supplier_id}`}>{d.supplier_name}</Link>
                ) : (
                  (d.party_name ?? '')
                )}
              </td>
              <td className="num">{money(d.total_amount, d.currency)}</td>
              <td className="muted">
                <OpenFile path={`/migration/history/${d.id}/file`} /> {d.source_path}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
