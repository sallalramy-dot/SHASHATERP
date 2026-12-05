import { useRef, useState, type ReactNode } from 'react';
import { api, can, currentUserId } from './api';
import { DataTable, type Column } from './DataTable';
import { ask, toast } from './feedback';
import { t } from './i18n';
import { Icon } from './icons';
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
  openPdf,
  post,
  Status,
  useAction,
  useApi,
} from './ui';

/**
 * Quality (ISO 9001): overview, controlled documents, NCR, CAPA,
 * certificates, audits, supplier ratings and settings. The server enforces
 * every rule (who may decide, approve or verify); the screens only offer
 * the actions that apply.
 */

interface Person {
  id: string;
  display_name: string;
}
const usePeople = () => useApi<Person[]>('/quality/people').data ?? [];

const patch = <T,>(path: string, body: object) =>
  api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });

function PersonSelect({
  value,
  onChange,
  people,
  empty = '–',
}: {
  value: string;
  onChange: (v: string) => void;
  people: Person[];
  empty?: string;
}) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{empty}</option>
      {people.map((p) => (
        <option key={p.id} value={p.id}>
          {p.display_name}
        </option>
      ))}
    </select>
  );
}

function Tile({
  label,
  value,
  to,
  tone,
  hint,
}: {
  label: string;
  value: ReactNode;
  to: string;
  tone?: 'bad' | 'warn' | 'ok';
  hint?: string;
}) {
  return (
    <a className={`kpi${tone ? ` ${tone}` : ''}`} href={`#${to}`}>
      <div className="kpi-label">{label}</div>
      <div className={`kpi-value${tone === 'bad' ? ' bad-text' : ''}`}>{value}</div>
      {hint && <div className="kpi-sub">{hint}</div>}
    </a>
  );
}

/** Upload a file to a record and run `then` after. */
function UploadButton({
  entityType,
  entityId,
  label,
  onDone,
}: {
  entityType: string;
  entityId: string;
  label: string;
  onDone: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const action = useAction();
  if (!can('documents.upload')) return null;
  return (
    <>
      <input
        ref={ref}
        type="file"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          void action.run(async () => {
            const form = new FormData();
            form.append('file', f);
            form.append('entityType', entityType);
            form.append('entityId', entityId);
            await api('/documents', { method: 'POST', body: form });
            toast(t('File attached'));
            onDone();
          });
        }}
      />
      <button onClick={() => ref.current?.click()} disabled={action.busy}>
        <Icon name="upload" size={16} /> {label}
      </button>
      <ErrorText error={action.error} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

interface Overview {
  today: string;
  documents: { effective: number; draft: number; review_due: number; in_review: number };
  ncrs: { open: number; open_major: number; this_year: number; cost_this_year: string };
  capas: { open: number; overdue: number; to_verify: number };
  certificates: { active: number; expired: number; expiring_90: number; surveillance_due: number };
  suppliers: {
    approved: number;
    conditional: number;
    disapproved: number;
    active_not_evaluated: number;
    review_due: number;
  };
  audits: { next_30_days: number; late: number; open_findings: number };
  calibration: { instruments: number; out: number; due_30_days: number };
  expiring_certificates: {
    id: string;
    code: string;
    standard: string;
    title: string;
    expires_on: string | null;
    next_surveillance: string | null;
    sku: string | null;
  }[];
  next_audits: {
    id: string;
    number: string;
    kind: string;
    title: string;
    planned_date: string;
    status: string;
  }[];
  overdue_capas: {
    id: string;
    number: string;
    title: string;
    due_date: string;
    owner_name: string;
  }[];
}

export function QualityOverview() {
  const { data, error } = useApi<Overview>('/quality/overview');
  const [raising, setRaising] = useState(false);
  if (!data) return <ErrorText error={error} />;
  const d = data;
  return (
    <section className="page">
      <div className="toolbar">
        <h2>{t('Quality')}</h2>
        <span className="muted">ISO 9001:2015</span>
        <span className="grow" />
        {can('quality.ncr.raise') && (
          <button className="primary" onClick={() => setRaising(true)}>
            <Icon name="plus" size={16} /> {t('Report a nonconformance')}
          </button>
        )}
      </div>
      {raising && <NewNcr onDone={(id) => (id ? go(`/ncrs/${id}`) : setRaising(false))} />}
      <div className="kpis">
        <Tile
          label={t('Open NCRs')}
          value={d.ncrs.open}
          to="/ncrs"
          tone={d.ncrs.open_major ? 'bad' : undefined}
          hint={t('{n} major or critical', { n: d.ncrs.open_major })}
        />
        <Tile
          label={t('Open CAPAs')}
          value={d.capas.open}
          to="/capas"
          tone={d.capas.overdue ? 'bad' : undefined}
          hint={t('{n} overdue, {m} to verify', { n: d.capas.overdue, m: d.capas.to_verify })}
        />
        <Tile
          label={t('Certificates')}
          value={d.certificates.active}
          to="/certificates"
          tone={d.certificates.expired ? 'bad' : d.certificates.expiring_90 ? 'warn' : 'ok'}
          hint={t('{n} expired, {m} expire in 90 days', {
            n: d.certificates.expired,
            m: d.certificates.expiring_90,
          })}
        />
        <Tile
          label={t('Documents in force')}
          value={d.documents.effective}
          to="/quality-documents"
          tone={d.documents.review_due ? 'warn' : undefined}
          hint={t('{n} due for review, {m} in approval', {
            n: d.documents.review_due,
            m: d.documents.in_review,
          })}
        />
        <Tile
          label={t('Approved suppliers')}
          value={d.suppliers.approved}
          to="/supplier-ratings"
          tone={d.suppliers.active_not_evaluated || d.suppliers.disapproved ? 'warn' : undefined}
          hint={t('{n} in use but not evaluated', { n: d.suppliers.active_not_evaluated })}
        />
        <Tile
          label={t('Audits in 30 days')}
          value={d.audits.next_30_days}
          to="/quality-audits"
          tone={d.audits.late ? 'bad' : undefined}
          hint={t('{n} open findings', { n: d.audits.open_findings })}
        />
        <Tile
          label={t('Instruments')}
          value={d.calibration.instruments}
          to="/equipment"
          tone={d.calibration.out ? 'bad' : d.calibration.due_30_days ? 'warn' : undefined}
          hint={t('{n} out of calibration, {m} due in 30 days', {
            n: d.calibration.out,
            m: d.calibration.due_30_days,
          })}
        />
        <Tile
          label={t('Cost of poor quality this year')}
          value={money(d.ncrs.cost_this_year, 'AED')}
          to="/ncrs"
          hint={t('{n} NCRs this year', { n: d.ncrs.this_year })}
        />
      </div>
      <div className="cols">
        <Card title={t('Certificates and surveillance coming up')}>
          {d.expiring_certificates.length ? (
            <table>
              <tbody>
                {d.expiring_certificates.map((c) => (
                  <tr key={c.id} className="click" onClick={() => go(`/certificates/${c.id}`)}>
                    <td>{c.code}</td>
                    <td>
                      {c.standard} {c.sku ? `· ${c.sku}` : ''}
                    </td>
                    <td>
                      {c.expires_on && `${t('Expires')} ${date(c.expires_on)}`}
                      {c.next_surveillance &&
                        ` · ${t('Surveillance')} ${date(c.next_surveillance)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">{t('Nothing in the next 90 days.')}</p>
          )}
        </Card>
        <Card title={t('Audit programme')}>
          {d.next_audits.length ? (
            <table>
              <tbody>
                {d.next_audits.map((a) => (
                  <tr key={a.id} className="click" onClick={() => go(`/quality-audits/${a.id}`)}>
                    <td>{a.number}</td>
                    <td>{a.title}</td>
                    <td>{date(a.planned_date)}</td>
                    <td>
                      <Status value={a.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">{t('No audits planned.')}</p>
          )}
        </Card>
      </div>
      {!!d.overdue_capas.length && (
        <Card title={t('Overdue CAPAs')}>
          <table>
            <tbody>
              {d.overdue_capas.map((c) => (
                <tr key={c.id} className="click" onClick={() => go(`/capas/${c.id}`)}>
                  <td>{c.number}</td>
                  <td>{c.title}</td>
                  <td>{c.owner_name}</td>
                  <td className="bad-text">{date(c.due_date)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Controlled documents
// ---------------------------------------------------------------------------

const DOC_TYPES = [
  'manual',
  'policy',
  'procedure',
  'work_instruction',
  'form',
  'specification',
  'plan',
  'external',
];

interface DocRow {
  id: string;
  code: string;
  title: string;
  doc_type: string;
  process_area: string | null;
  iso_clauses: string[];
  owner_name: string | null;
  status: string;
  current_revision: string | null;
  effective_from: string | null;
  next_review: string | null;
  work_status: string | null;
  review_months: number | null;
}
interface DocFull extends DocRow {
  owner_id: string | null;
  obsolete_reason: string | null;
  revisions: {
    id: string;
    revision: string;
    change_summary: string;
    status: string;
    prepared_by_name: string | null;
    approved_at: string | null;
    effective_from: string | null;
    file_id: string | null;
    file_name: string | null;
  }[];
  approval: ApprovalSummary | null;
}

export function QualityDocuments({ canManage }: { canManage: boolean }) {
  const list = useApi<DocRow[]>('/quality/documents');
  const [adding, setAdding] = useState(false);
  const today = new Date().toISOString().slice(0, 10);
  const columns: Column<DocRow>[] = [
    { key: 'code', label: t('Code'), value: (r) => r.code },
    { key: 'title', label: t('Title'), value: (r) => r.title },
    { key: 'type', label: t('Type'), value: (r) => t(labelOf(r.doc_type)), facet: true },
    { key: 'rev', label: t('Rev'), value: (r) => r.current_revision ?? '–' },
    { key: 'area', label: t('Process'), value: (r) => r.process_area ?? '', facet: true },
    {
      key: 'clauses',
      label: t('ISO clauses'),
      value: (r) => r.iso_clauses.join(', '),
      hidden: true,
    },
    { key: 'owner', label: t('Owner'), value: (r) => r.owner_name ?? '', facet: true },
    {
      key: 'review',
      label: t('Next review'),
      value: (r) => r.next_review,
      kind: 'date',
      render: (r) => (
        <span className={r.next_review && r.next_review <= today ? 'bad-text' : ''}>
          {date(r.next_review)}
        </span>
      ),
    },
    {
      key: 'status',
      label: t('Status'),
      value: (r) => r.status,
      kind: 'status',
      facet: true,
      render: (r) => (
        <>
          <Status value={r.status} />
          {r.work_status && r.status !== 'draft' && <Status value={`revision_${r.work_status}`} />}
        </>
      ),
    },
  ];
  return (
    <DataTable
      listKey="quality-documents"
      title={t('Controlled documents')}
      rows={list.data}
      error={list.error}
      columns={columns}
      rowKey={(r) => r.id}
      onOpen={(r) => go(`/quality-documents/${r.id}`)}
      userId={currentUserId() ?? undefined}
      presets={[
        { name: 'In force', state: { filters: { status: ['effective'] } } },
        { name: 'By process', state: { group: 'area' } },
      ]}
      empty={t('No controlled documents yet. Start with the quality manual and procedures.')}
      actions={
        canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> {t('New document')}
          </button>
        )
      }
      intro={
        adding && (
          <NewDocument onDone={(id) => (id ? go(`/quality-documents/${id}`) : setAdding(false))} />
        )
      }
    />
  );
}

function NewDocument({ onDone }: { onDone: (id?: string) => void }) {
  const people = usePeople();
  const [f, setF] = useState({
    title: '',
    docType: 'procedure',
    code: '',
    processArea: '',
    isoClauses: '',
    ownerId: '',
  });
  const action = useAction();
  return (
    <Card title={t('New controlled document')}>
      <div className="grid">
        <Field label={t('Title')} wide>
          <input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        </Field>
        <Field label={t('Type')}>
          <select value={f.docType} onChange={(e) => setF({ ...f, docType: e.target.value })}>
            {DOC_TYPES.map((d) => (
              <option key={d} value={d}>
                {t(labelOf(d))}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('Code (blank = next number)')}>
          <input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
        </Field>
        <Field label={t('Process')}>
          <input
            value={f.processArea}
            placeholder={t('Sales, Purchasing, Production…')}
            onChange={(e) => setF({ ...f, processArea: e.target.value })}
          />
        </Field>
        <Field label={t('ISO clauses')}>
          <input
            value={f.isoClauses}
            placeholder="7.5, 8.4"
            onChange={(e) => setF({ ...f, isoClauses: e.target.value })}
          />
        </Field>
        <Field label={t('Owner')}>
          <PersonSelect
            value={f.ownerId}
            onChange={(v) => setF({ ...f, ownerId: v })}
            people={people}
            empty={t('Me')}
          />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || f.title.length < 2}
          onClick={() =>
            action.run(async () => {
              const d = await post<{ id: string }>('/quality/documents', {
                title: f.title,
                docType: f.docType,
                code: f.code || null,
                processArea: f.processArea || null,
                isoClauses: f.isoClauses
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
                ownerId: f.ownerId || null,
              });
              onDone(d.id);
            })
          }
        >
          {t('Create')}
        </button>
        <button onClick={() => onDone()}>{t('Cancel')}</button>
      </div>
    </Card>
  );
}

export function QualityDocumentPage({ id, canManage }: { id: string; canManage: boolean }) {
  const doc = useApi<DocFull>(`/quality/documents/${id}`);
  const action = useAction();
  if (!doc.data) return <ErrorText error={doc.error} />;
  const d = doc.data;
  const work = d.revisions.find((r) => ['draft', 'in_review', 'rejected'].includes(r.status));
  const run = (fn: () => Promise<unknown>) => action.run(() => fn().then(doc.reload));
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/quality-documents">← Controlled documents</Link>
        <h2>
          {d.code} {d.title}
        </h2>
        <Status value={d.status} />
        {d.current_revision && (
          <span className="muted">{t('Rev {rev}', { rev: d.current_revision })}</span>
        )}
        <span className="grow" />
        {canManage && d.status === 'effective' && !work && (
          <button
            onClick={() =>
              run(async () => {
                const changeSummary = await ask(t('What changes in the new revision?'), {
                  required: true,
                });
                if (changeSummary) await post(`/quality/documents/${id}/revise`, { changeSummary });
              })
            }
          >
            {t('Start a revision')}
          </button>
        )}
        {canManage && d.status === 'effective' && (
          <button
            onClick={() =>
              run(async () => {
                const note = await ask(t('Reviewed with no change: note'), { required: true });
                if (note) await post(`/quality/documents/${id}/reviewed`, { note });
              })
            }
          >
            {t('Confirm review')}
          </button>
        )}
        {canManage && d.status !== 'obsolete' && (
          <button
            onClick={() =>
              run(async () => {
                const reason = await ask(t('Why is this document withdrawn?'), { required: true });
                if (reason) await post(`/quality/documents/${id}/obsolete`, { reason });
              })
            }
          >
            {t('Make obsolete')}
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      <div className="cols">
        <Card title={t('Document')}>
          <dl>
            <dt>{t('Type')}</dt>
            <dd>{t(labelOf(d.doc_type))}</dd>
            <dt>{t('Process')}</dt>
            <dd>{d.process_area ?? '–'}</dd>
            <dt>{t('ISO clauses')}</dt>
            <dd>{d.iso_clauses.join(', ') || '–'}</dd>
            <dt>{t('Owner')}</dt>
            <dd>{d.owner_name ?? '–'}</dd>
            <dt>{t('In force since')}</dt>
            <dd>{date(d.effective_from)}</dd>
            <dt>{t('Next review')}</dt>
            <dd>{date(d.next_review)}</dd>
            {d.obsolete_reason && (
              <>
                <dt>{t('Obsolete because')}</dt>
                <dd>{d.obsolete_reason}</dd>
              </>
            )}
          </dl>
        </Card>
        {work && (
          <Card
            title={t('Revision {rev} in work', { rev: work.revision })}
            actions={<Status value={work.status} />}
          >
            <p>{work.change_summary}</p>
            <p className="muted">
              {work.file_name ? (
                <a
                  href="#"
                  onClick={(e) => {
                    e.preventDefault();
                    void openPdf(`/documents/${work.file_id}/content`);
                  }}
                >
                  {work.file_name}
                </a>
              ) : (
                t('No file attached yet.')
              )}
            </p>
            {canManage && work.status !== 'in_review' && (
              <div className="buttons">
                <UploadButton
                  entityType="qms_revision"
                  entityId={work.id}
                  label={work.file_id ? t('Replace file') : t('Attach file')}
                  onDone={() => void doc.reload()}
                />
                <button
                  className="primary"
                  disabled={!work.file_id || action.busy}
                  onClick={() => run(() => post(`/quality/revisions/${work.id}/submit`))}
                >
                  {t('Send for approval')}
                </button>
                {d.status !== 'draft' && (
                  <button onClick={() => run(() => post(`/quality/revisions/${work.id}/withdraw`))}>
                    {t('Withdraw revision')}
                  </button>
                )}
              </div>
            )}
          </Card>
        )}
      </div>
      {d.approval && <ApprovalCard approval={d.approval} />}
      <Card title={t('Revision history')}>
        <table>
          <thead>
            <tr>
              <th>{t('Rev')}</th>
              <th>{t('Change')}</th>
              <th>{t('Prepared by')}</th>
              <th>{t('In force from')}</th>
              <th>{t('File')}</th>
              <th>{t('Status')}</th>
            </tr>
          </thead>
          <tbody>
            {d.revisions.map((r) => (
              <tr key={r.id}>
                <td>{r.revision}</td>
                <td>{r.change_summary}</td>
                <td>{r.prepared_by_name ?? '–'}</td>
                <td>{date(r.effective_from)}</td>
                <td>
                  {r.file_id ? (
                    <a
                      href="#"
                      onClick={(e) => {
                        e.preventDefault();
                        void openPdf(`/documents/${r.file_id}/content`);
                      }}
                    >
                      {r.file_name}
                    </a>
                  ) : (
                    '–'
                  )}
                </td>
                <td>
                  <Status value={r.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}

// ---------------------------------------------------------------------------
// NCR
// ---------------------------------------------------------------------------

const NCR_SOURCES = [
  'incoming',
  'in_process',
  'final_inspection',
  'site',
  'customer_complaint',
  'supplier',
  'internal_audit',
  'other',
];
const DISPOSITIONS = ['use_as_is', 'rework', 'repair', 'scrap', 'return_to_supplier', 'regrade'];

interface NcrRow {
  id: string;
  number: string;
  title: string;
  source: string;
  severity: string;
  status: string;
  detected_on: string;
  disposition: string | null;
  cost_aed: string;
  capa_required: boolean;
  serial_no: string | null;
  supplier_name: string | null;
  sku: string | null;
  product_name: string | null;
  deal_no: string | number | null;
  detected_by_name: string | null;
  capa_number: string | null;
}
interface NcrFull extends NcrRow {
  description: string | null;
  containment: string | null;
  root_cause: string | null;
  disposition_notes: string | null;
  quantity: string | null;
  tender_id: string | null;
  deal_title: string | null;
  project_id: string | null;
  project_code: string | null;
  supplier_id: string | null;
  supplier_code: string | null;
  product_id: string | null;
  purchase_order_id: string | null;
  po_number: string | null;
  goods_receipt_id: string | null;
  grn_number: string | null;
  customer_name: string | null;
  closed_by_name: string | null;
  closed_at: string | null;
  closure_notes: string | null;
  capas: { id: string; number: string; title: string; status: string; due_date: string }[];
}

export function NcrList() {
  const list = useApi<NcrRow[]>('/quality/ncrs');
  const [adding, setAdding] = useState(false);
  const OPEN = ['open', 'investigating', 'dispositioned'];
  const columns: Column<NcrRow>[] = [
    { key: 'number', label: t('NCR'), value: (r) => r.number },
    { key: 'title', label: t('Nonconformance'), value: (r) => r.title },
    { key: 'source', label: t('Source'), value: (r) => t(labelOf(r.source)), facet: true },
    {
      key: 'severity',
      label: t('Severity'),
      value: (r) => r.severity,
      kind: 'status',
      facet: true,
    },
    { key: 'deal', label: t('Deal'), value: (r) => (r.deal_no ? String(r.deal_no) : '') },
    { key: 'product', label: t('Product'), value: (r) => r.sku ?? '', facet: true },
    { key: 'serial', label: t('Serial'), value: (r) => r.serial_no ?? '', hidden: true },
    { key: 'supplier', label: t('Supplier'), value: (r) => r.supplier_name ?? '', facet: true },
    { key: 'detected', label: t('Found on'), value: (r) => r.detected_on, kind: 'date' },
    {
      key: 'disposition',
      label: t('Disposition'),
      value: (r) => (r.disposition ? t(labelOf(r.disposition)) : ''),
      facet: true,
    },
    {
      key: 'capa',
      label: t('CAPA'),
      value: (r) => r.capa_number ?? (r.capa_required ? t('Needed') : ''),
    },
    {
      key: 'cost',
      label: t('Cost'),
      value: (r) => Number(r.cost_aed),
      kind: 'money',
      total: true,
      hidden: true,
    },
    { key: 'status', label: t('Status'), value: (r) => r.status, kind: 'status', facet: true },
  ];
  return (
    <DataTable
      listKey="ncrs"
      title={t('Nonconformance reports')}
      rows={list.data}
      error={list.error}
      columns={columns}
      rowKey={(r) => r.id}
      onOpen={(r) => go(`/ncrs/${r.id}`)}
      userId={currentUserId() ?? undefined}
      exportName="NCR register"
      presets={[
        { name: 'Open', state: { filters: { status: OPEN } } },
        { name: 'By supplier', state: { group: 'supplier' } },
        { name: 'By source', state: { group: 'source' } },
      ]}
      empty={t('No NCRs.')}
      actions={
        can('quality.ncr.raise') && (
          <button className="primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> {t('Report a nonconformance')}
          </button>
        )
      }
      intro={adding && <NewNcr onDone={(id) => (id ? go(`/ncrs/${id}`) : setAdding(false))} />}
    />
  );
}

function NewNcr({ onDone }: { onDone: (id?: string) => void }) {
  const deals = useApi<{ id: string; deal_no: number; title: string }[]>('/tenders').data ?? [];
  const suppliers =
    useApi<{ id: string; code: string; name: string }[]>(
      can('procurement.suppliers.read') ? '/suppliers' : null,
    ).data ?? [];
  const products =
    useApi<{ id: string; sku: string; name: string }[]>(
      can('engineering.products.read') ? '/products?status=active' : null,
    ).data ?? [];
  const [f, setF] = useState({
    title: '',
    description: '',
    source: 'in_process',
    severity: 'minor',
    tenderId: '',
    productId: '',
    serialNo: '',
    supplierId: '',
    quantity: '',
    containment: '',
  });
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title={t('Report a nonconformance')}>
      <div className="grid">
        <Field label={t('What is wrong')} wide>
          <input value={f.title} onChange={set('title')} />
        </Field>
        <Field label={t('Found at')}>
          <select value={f.source} onChange={set('source')}>
            {NCR_SOURCES.map((s) => (
              <option key={s} value={s}>
                {t(labelOf(s))}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('Severity')}>
          <select value={f.severity} onChange={set('severity')}>
            {['minor', 'major', 'critical'].map((s) => (
              <option key={s} value={s}>
                {t(labelOf(s))}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('Deal')}>
          <select value={f.tenderId} onChange={set('tenderId')}>
            <option value="">–</option>
            {deals.map((d) => (
              <option key={d.id} value={d.id}>
                {d.deal_no} {d.title}
              </option>
            ))}
          </select>
        </Field>
        {!!products.length && (
          <Field label={t('Product')}>
            <select value={f.productId} onChange={set('productId')}>
              <option value="">–</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.sku} {p.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label={t('Serial number')}>
          <input value={f.serialNo} onChange={set('serialNo')} />
        </Field>
        {!!suppliers.length && (
          <Field label={t('Supplier')}>
            <select value={f.supplierId} onChange={set('supplierId')}>
              <option value="">–</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.code} {s.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label={t('Quantity')}>
          <input value={f.quantity} inputMode="decimal" onChange={set('quantity')} />
        </Field>
        <Field label={t('Details')} wide>
          <textarea rows={3} value={f.description} onChange={set('description')} />
        </Field>
        <Field label={t('What was done straight away (containment)')} wide>
          <input value={f.containment} onChange={set('containment')} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || f.title.trim().length < 3}
          onClick={() =>
            action.run(async () => {
              const n = await post<{ id: string; number: string }>('/quality/ncrs', {
                title: f.title,
                description: f.description || null,
                source: f.source,
                severity: f.severity,
                tenderId: f.tenderId || null,
                productId: f.productId || null,
                serialNo: f.serialNo || null,
                supplierId: f.supplierId || null,
                quantity: f.quantity || null,
                containment: f.containment || null,
              });
              toast(t('{n} sent to Quality', { n: n.number }));
              onDone(n.id);
            })
          }
        >
          {t('Send to Quality')}
        </button>
        <button onClick={() => onDone()}>{t('Cancel')}</button>
      </div>
    </Card>
  );
}

export function NcrPage({ id, canManage }: { id: string; canManage: boolean }) {
  const ncr = useApi<NcrFull>(`/quality/ncrs/${id}`);
  const action = useAction();
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  const [capa, setCapa] = useState(false);
  if (!ncr.data) return <ErrorText error={ncr.error} />;
  const n = ncr.data;
  const open = !['closed', 'cancelled'].includes(n.status);
  const run = (fn: () => Promise<unknown>) => action.run(() => fn().then(ncr.reload));
  const form = edit ?? {
    severity: n.severity,
    containment: n.containment ?? '',
    rootCause: n.root_cause ?? '',
    disposition: n.disposition ?? '',
    dispositionNotes: n.disposition_notes ?? '',
    costAed: Number(n.cost_aed).toFixed(2),
  };
  const set = (k: string) => (e: { target: { value: string } }) =>
    setEdit({ ...form, [k]: e.target.value });
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/ncrs">← Nonconformance reports</Link>
        <h2>
          {n.number}: {n.title}
        </h2>
        <Status value={n.severity} />
        <Status value={n.status} />
        <span className="grow" />
        {canManage && open && !n.capas.some((c) => c.status !== 'cancelled') && (
          <button onClick={() => setCapa(true)}>{t('Raise CAPA')}</button>
        )}
        {canManage && open && (
          <button
            className="primary"
            onClick={() =>
              run(async () => {
                const notes = await ask(t('Closing note'), {});
                if (notes === null) return;
                await post(`/quality/ncrs/${id}/close`, { notes: notes || null });
              })
            }
          >
            {t('Close NCR')}
          </button>
        )}
        {canManage && open && (
          <button
            onClick={() =>
              run(async () => {
                const reason = await ask(t('Why cancel this NCR?'), { required: true });
                if (reason) await post(`/quality/ncrs/${id}/cancel`, { reason });
              })
            }
          >
            {t('Cancel')}
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      {capa && (
        <NewCapa
          ncr={{ id: n.id, title: n.title, description: n.description }}
          onDone={(cid) => (cid ? go(`/capas/${cid}`) : setCapa(false))}
        />
      )}
      <div className="cols">
        <Card title={t('What and where')}>
          <dl>
            <dt>{t('Found at')}</dt>
            <dd>
              {t(labelOf(n.source))}, {date(n.detected_on)}
              {n.detected_by_name ? ` · ${n.detected_by_name}` : ''}
            </dd>
            {n.tender_id && (
              <>
                <dt>{t('Deal')}</dt>
                <dd>
                  <Link to={`/tenders/${n.tender_id}`}>{`${n.deal_no} ${n.deal_title ?? ''}`}</Link>
                </dd>
              </>
            )}
            {n.project_code && (
              <>
                <dt>{t('Project')}</dt>
                <dd>
                  <Link to={`/projects/${n.project_id}`}>{n.project_code}</Link>
                </dd>
              </>
            )}
            {n.sku && (
              <>
                <dt>{t('Product')}</dt>
                <dd>
                  {n.sku} {n.product_name}
                </dd>
              </>
            )}
            {n.serial_no && (
              <>
                <dt>{t('Serial')}</dt>
                <dd>{n.serial_no}</dd>
              </>
            )}
            {n.quantity && (
              <>
                <dt>{t('Quantity')}</dt>
                <dd>{Number(n.quantity)}</dd>
              </>
            )}
            {n.supplier_name && (
              <>
                <dt>{t('Supplier')}</dt>
                <dd>
                  <Link
                    to={`/suppliers/${n.supplier_id}`}
                  >{`${n.supplier_code} ${n.supplier_name}`}</Link>
                </dd>
              </>
            )}
            {n.po_number && (
              <>
                <dt>{t('Purchase order')}</dt>
                <dd>
                  <Link to={`/purchase-orders/${n.purchase_order_id}`}>{n.po_number}</Link>
                </dd>
              </>
            )}
            {n.grn_number && (
              <>
                <dt>{t('Goods receipt')}</dt>
                <dd>
                  <Link to={`/goods-receipts/${n.goods_receipt_id}`}>{n.grn_number}</Link>
                </dd>
              </>
            )}
            {n.customer_name && (
              <>
                <dt>{t('Customer')}</dt>
                <dd>{n.customer_name}</dd>
              </>
            )}
          </dl>
          {n.description && <p style={{ whiteSpace: 'pre-wrap' }}>{n.description}</p>}
        </Card>
        <Card title={t('Corrective action')}>
          {n.capas.length ? (
            <ul className="plain">
              {n.capas.map((c) => (
                <li key={c.id}>
                  <Link to={`/capas/${c.id}`}>{c.number}</Link> {c.title}{' '}
                  <Status value={c.status} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">
              {n.capa_required
                ? t('This NCR needs a CAPA before it can close.')
                : t('No CAPA needed unless the cause could repeat.')}
            </p>
          )}
          {n.closed_at && (
            <p className="muted">
              {t('Closed by {name} on {date}', {
                name: n.closed_by_name ?? '',
                date: date(n.closed_at),
              })}
              {n.closure_notes ? `: ${n.closure_notes}` : ''}
            </p>
          )}
        </Card>
      </div>
      <Card title={t('Investigation and decision')}>
        <div className="grid">
          <Field label={t('Severity')}>
            <select value={form.severity} onChange={set('severity')} disabled={!canManage || !open}>
              {['minor', 'major', 'critical'].map((s) => (
                <option key={s} value={s}>
                  {t(labelOf(s))}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('Disposition')}>
            <select
              value={form.disposition}
              onChange={set('disposition')}
              disabled={!canManage || !open}
            >
              <option value="">{t('Not decided')}</option>
              {DISPOSITIONS.map((d) => (
                <option key={d} value={d}>
                  {t(labelOf(d))}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('Cost of poor quality (AED)')}>
            <input
              value={form.costAed}
              inputMode="decimal"
              onChange={set('costAed')}
              disabled={!canManage || !open}
            />
          </Field>
          <Field label={t('Containment')} wide>
            <input
              value={form.containment}
              onChange={set('containment')}
              disabled={!canManage || !open}
            />
          </Field>
          <Field label={t('Root cause')} wide>
            <textarea
              rows={3}
              value={form.rootCause}
              onChange={set('rootCause')}
              disabled={!canManage || !open}
            />
          </Field>
          <Field label={t('Decision notes')} wide>
            <textarea
              rows={2}
              value={form.dispositionNotes}
              onChange={set('dispositionNotes')}
              disabled={!canManage || !open}
            />
          </Field>
        </div>
        {canManage && open && edit && (
          <div className="buttons">
            <button
              className="primary"
              disabled={action.busy}
              onClick={() =>
                run(async () => {
                  await patch(`/quality/ncrs/${id}`, {
                    severity: form.severity,
                    containment: form.containment || null,
                    rootCause: form.rootCause || null,
                    disposition: form.disposition || null,
                    dispositionNotes: form.dispositionNotes || null,
                    costAed: form.costAed || '0',
                  });
                  setEdit(null);
                })
              }
            >
              {t('Save')}
            </button>
            <button onClick={() => setEdit(null)}>{t('Discard')}</button>
          </div>
        )}
      </Card>
    </section>
  );
}

// ---------------------------------------------------------------------------
// CAPA
// ---------------------------------------------------------------------------

interface CapaRow {
  id: string;
  number: string;
  kind: string;
  title: string;
  status: string;
  due_date: string;
  effectiveness_due: string | null;
  effectiveness_result: string | null;
  owner_name: string;
  ncr_number: string | null;
  audit_number: string | null;
  open_actions: number;
}
interface CapaFull extends CapaRow {
  problem: string;
  owner_id: string;
  root_cause: string | null;
  root_cause_method: string | null;
  ncr_id: string | null;
  ncr_title: string | null;
  audit_id: string | null;
  audit_title: string | null;
  verification_notes: string | null;
  verified_by_name: string | null;
  verified_at: string | null;
  actions: {
    id: string;
    line_no: number;
    description: string;
    owner_id: string | null;
    owner_name: string | null;
    due_date: string | null;
    done_at: string | null;
    done_by_name: string | null;
    notes: string | null;
  }[];
  findings: {
    id: string;
    line_no: number;
    kind: string;
    clause: string | null;
    description: string;
  }[];
}

export function CapaList({ canManage }: { canManage: boolean }) {
  const list = useApi<CapaRow[]>('/quality/capas');
  const [adding, setAdding] = useState(false);
  const today = new Date().toISOString().slice(0, 10);
  const columns: Column<CapaRow>[] = [
    { key: 'number', label: t('CAPA'), value: (r) => r.number },
    { key: 'title', label: t('Title'), value: (r) => r.title },
    { key: 'kind', label: t('Kind'), value: (r) => t(labelOf(r.kind)), facet: true },
    {
      key: 'from',
      label: t('From'),
      value: (r) => r.ncr_number ?? r.audit_number ?? '',
    },
    { key: 'owner', label: t('Owner'), value: (r) => r.owner_name, facet: true },
    {
      key: 'due',
      label: t('Due'),
      value: (r) => r.due_date,
      kind: 'date',
      render: (r) => (
        <span
          className={
            ['open', 'in_progress'].includes(r.status) && r.due_date < today ? 'bad-text' : ''
          }
        >
          {date(r.due_date)}
        </span>
      ),
    },
    { key: 'actions', label: t('Open actions'), value: (r) => r.open_actions, kind: 'number' },
    { key: 'status', label: t('Status'), value: (r) => r.status, kind: 'status', facet: true },
  ];
  return (
    <DataTable
      listKey="capas"
      title={t('Corrective and preventive actions')}
      rows={list.data}
      error={list.error}
      columns={columns}
      rowKey={(r) => r.id}
      onOpen={(r) => go(`/capas/${r.id}`)}
      userId={currentUserId() ?? undefined}
      presets={[
        { name: 'Open', state: { filters: { status: ['open', 'in_progress', 'verification'] } } },
        { name: 'By owner', state: { group: 'owner' } },
      ]}
      empty={t('No CAPAs.')}
      actions={
        canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> {t('New CAPA')}
          </button>
        )
      }
      intro={adding && <NewCapa onDone={(id) => (id ? go(`/capas/${id}`) : setAdding(false))} />}
    />
  );
}

function NewCapa({
  ncr,
  finding,
  onDone,
}: {
  ncr?: { id: string; title: string; description: string | null };
  finding?: { id: string; description: string; auditTitle: string };
  onDone: (id?: string) => void;
}) {
  const people = usePeople();
  const [f, setF] = useState({
    kind: 'corrective',
    title: ncr?.title ?? finding?.description.slice(0, 120) ?? '',
    problem: ncr?.description ?? ncr?.title ?? finding?.description ?? '',
    ownerId: '',
    dueDate: '',
    action: '',
  });
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title={t('New corrective / preventive action')}>
      <div className="grid">
        <Field label={t('Title')} wide>
          <input value={f.title} onChange={set('title')} />
        </Field>
        <Field label={t('Kind')}>
          <select value={f.kind} onChange={set('kind')}>
            <option value="corrective">{t('Corrective')}</option>
            <option value="preventive">{t('Preventive')}</option>
          </select>
        </Field>
        <Field label={t('Owner')}>
          <PersonSelect
            value={f.ownerId}
            onChange={(v) => setF({ ...f, ownerId: v })}
            people={people}
          />
        </Field>
        <Field label={t('Due (blank = default)')}>
          <input type="date" value={f.dueDate} onChange={set('dueDate')} />
        </Field>
        <Field label={t('Problem')} wide>
          <textarea rows={3} value={f.problem} onChange={set('problem')} />
        </Field>
        <Field label={t('First action')} wide>
          <input value={f.action} onChange={set('action')} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || !f.ownerId || f.title.length < 3 || f.problem.length < 3}
          onClick={() =>
            action.run(async () => {
              const c = await post<{ id: string }>('/quality/capas', {
                kind: f.kind,
                title: f.title,
                problem: f.problem,
                ownerId: f.ownerId,
                dueDate: f.dueDate || null,
                ncrId: ncr?.id ?? null,
                auditFindingId: finding?.id ?? null,
                actions: f.action.trim() ? [{ description: f.action.trim() }] : [],
              });
              onDone(c.id);
            })
          }
        >
          {t('Create')}
        </button>
        <button onClick={() => onDone()}>{t('Cancel')}</button>
      </div>
    </Card>
  );
}

export function CapaPage({ id, canManage }: { id: string; canManage: boolean }) {
  const capa = useApi<CapaFull>(`/quality/capas/${id}`);
  const people = usePeople();
  const action = useAction();
  const [root, setRoot] = useState<{ rootCause: string; rootCauseMethod: string } | null>(null);
  const [newAction, setNewAction] = useState({ description: '', ownerId: '', dueDate: '' });
  if (!capa.data) return <ErrorText error={capa.error} />;
  const c = capa.data;
  const me = currentUserId();
  const isOwner = c.owner_id === me;
  const canWork = (canManage || isOwner) && ['open', 'in_progress'].includes(c.status);
  const run = (fn: () => Promise<unknown>) => action.run(() => fn().then(capa.reload));
  const rc = root ?? { rootCause: c.root_cause ?? '', rootCauseMethod: c.root_cause_method ?? '' };
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/capas">← CAPAs</Link>
        <h2>
          {c.number}: {c.title}
        </h2>
        <Status value={c.status} />
        <span className="grow" />
        {canWork && (
          <button className="primary" onClick={() => run(() => post(`/quality/capas/${id}/ready`))}>
            {t('Actions done: ask for verification')}
          </button>
        )}
        {canManage && c.status === 'verification' && !isOwner && (
          <>
            <button
              className="primary"
              onClick={() =>
                run(async () => {
                  const notes = await ask(t('Evidence that it worked'), { required: true });
                  if (notes)
                    await post(`/quality/capas/${id}/verify`, { result: 'effective', notes });
                })
              }
            >
              {t('Effective: close')}
            </button>
            <button
              onClick={() =>
                run(async () => {
                  const notes = await ask(t('Why was it not effective?'), { required: true });
                  if (notes)
                    await post(`/quality/capas/${id}/verify`, { result: 'not_effective', notes });
                })
              }
            >
              {t('Not effective')}
            </button>
          </>
        )}
        {canManage && !['closed', 'cancelled'].includes(c.status) && (
          <button
            onClick={() =>
              run(async () => {
                const reason = await ask(t('Why cancel this CAPA?'), { required: true });
                if (reason) await post(`/quality/capas/${id}/cancel`, { reason });
              })
            }
          >
            {t('Cancel')}
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      <div className="cols">
        <Card title={t('Problem')}>
          <p style={{ whiteSpace: 'pre-wrap' }}>{c.problem}</p>
          <dl>
            <dt>{t('Owner')}</dt>
            <dd>{c.owner_name}</dd>
            <dt>{t('Due')}</dt>
            <dd>{date(c.due_date)}</dd>
            {c.ncr_number && (
              <>
                <dt>{t('From NCR')}</dt>
                <dd>
                  <Link to={`/ncrs/${c.ncr_id}`}>{`${c.ncr_number} ${c.ncr_title ?? ''}`}</Link>
                </dd>
              </>
            )}
            {c.audit_number && (
              <>
                <dt>{t('From audit')}</dt>
                <dd>
                  <Link
                    to={`/quality-audits/${c.audit_id}`}
                  >{`${c.audit_number} ${c.audit_title ?? ''}`}</Link>
                </dd>
              </>
            )}
            {c.effectiveness_due && (
              <>
                <dt>{t('Effectiveness check by')}</dt>
                <dd>{date(c.effectiveness_due)}</dd>
              </>
            )}
            {c.verified_at && (
              <>
                <dt>{t('Verified')}</dt>
                <dd>
                  {t(labelOf(c.effectiveness_result ?? ''))}, {c.verified_by_name},{' '}
                  {date(c.verified_at)}
                  {c.verification_notes ? `: ${c.verification_notes}` : ''}
                </dd>
              </>
            )}
          </dl>
        </Card>
        <Card title={t('Root cause')}>
          <div className="grid">
            <Field label={t('Method')}>
              <select
                value={rc.rootCauseMethod}
                disabled={!canWork}
                onChange={(e) => setRoot({ ...rc, rootCauseMethod: e.target.value })}
              >
                <option value="">–</option>
                <option value="five_whys">{t('5 whys')}</option>
                <option value="fishbone">{t('Fishbone')}</option>
                <option value="eight_d">8D</option>
                <option value="other">{t('Other')}</option>
              </select>
            </Field>
            <Field label={t('Root cause')} wide>
              <textarea
                rows={4}
                value={rc.rootCause}
                disabled={!canWork}
                onChange={(e) => setRoot({ ...rc, rootCause: e.target.value })}
              />
            </Field>
          </div>
          {canWork && root && (
            <div className="buttons">
              <button
                className="primary"
                onClick={() =>
                  run(async () => {
                    await patch(`/quality/capas/${id}`, {
                      rootCause: rc.rootCause || null,
                      rootCauseMethod: rc.rootCauseMethod || null,
                    });
                    setRoot(null);
                  })
                }
              >
                {t('Save')}
              </button>
            </div>
          )}
        </Card>
      </div>
      <Card title={t('Actions')}>
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>{t('Action')}</th>
              <th>{t('Owner')}</th>
              <th>{t('Due')}</th>
              <th>{t('Done')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {c.actions.map((a) => (
              <tr key={a.id}>
                <td>{a.line_no}</td>
                <td>
                  {a.description}
                  {a.notes && <div className="muted">{a.notes}</div>}
                </td>
                <td>{a.owner_name ?? '–'}</td>
                <td>{date(a.due_date)}</td>
                <td>{a.done_at ? `${date(a.done_at)} · ${a.done_by_name ?? ''}` : '–'}</td>
                <td>
                  {!a.done_at &&
                    ['open', 'in_progress'].includes(c.status) &&
                    (canManage || isOwner || a.owner_id === me) && (
                      <button
                        onClick={() =>
                          run(async () => {
                            const notes = await ask(t('What was done?'), {});
                            if (notes === null) return;
                            await post(`/quality/capas/${id}/actions/${a.id}/done`, {
                              notes: notes || null,
                            });
                          })
                        }
                      >
                        {t('Mark done')}
                      </button>
                    )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {canWork && (
          <div className="grid">
            <Field label={t('New action')} wide>
              <input
                value={newAction.description}
                onChange={(e) => setNewAction({ ...newAction, description: e.target.value })}
              />
            </Field>
            <Field label={t('Owner')}>
              <PersonSelect
                value={newAction.ownerId}
                onChange={(v) => setNewAction({ ...newAction, ownerId: v })}
                people={people}
                empty={t('CAPA owner')}
              />
            </Field>
            <Field label={t('Due')}>
              <input
                type="date"
                value={newAction.dueDate}
                onChange={(e) => setNewAction({ ...newAction, dueDate: e.target.value })}
              />
            </Field>
            <div className="buttons">
              <button
                disabled={newAction.description.trim().length < 3}
                onClick={() =>
                  run(async () => {
                    await post(`/quality/capas/${id}/actions`, {
                      description: newAction.description,
                      ownerId: newAction.ownerId || null,
                      dueDate: newAction.dueDate || null,
                    });
                    setNewAction({ description: '', ownerId: '', dueDate: '' });
                  })
                }
              >
                {t('Add action')}
              </button>
            </div>
          </div>
        )}
      </Card>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Certificates
// ---------------------------------------------------------------------------

interface Cert {
  id: string;
  code: string;
  kind: string;
  standard: string;
  title: string;
  certificate_no: string | null;
  issuer: string | null;
  scope: string | null;
  product_id: string | null;
  product_family: string | null;
  sku: string | null;
  product_name: string | null;
  score: string | null;
  issued_on: string | null;
  expires_on: string | null;
  surveillance_months: number | null;
  next_surveillance: string | null;
  owner_id: string | null;
  owner_name: string | null;
  status: string;
  status_reason: string | null;
  notes: string | null;
  validity: string;
  file_id: string | null;
  audits?: {
    id: string;
    number: string;
    kind: string;
    title: string;
    planned_date: string;
    status: string;
  }[];
}

export function CertificateList({ canManage }: { canManage: boolean }) {
  const list = useApi<Cert[]>('/quality/certificates');
  const [adding, setAdding] = useState(false);
  const columns: Column<Cert>[] = [
    { key: 'code', label: t('Code'), value: (r) => r.code },
    { key: 'kind', label: t('Kind'), value: (r) => t(labelOf(r.kind)), facet: true },
    { key: 'standard', label: t('Standard'), value: (r) => r.standard, facet: true },
    { key: 'title', label: t('Title'), value: (r) => r.title },
    {
      key: 'covers',
      label: t('Covers'),
      value: (r) =>
        r.sku ?? r.product_family ?? (r.kind === 'management_system' ? t('Company') : ''),
    },
    { key: 'issuer', label: t('Issued by'), value: (r) => r.issuer ?? '', hidden: true },
    { key: 'expires', label: t('Expires'), value: (r) => r.expires_on, kind: 'date' },
    {
      key: 'surveillance',
      label: t('Next surveillance'),
      value: (r) => r.next_surveillance,
      kind: 'date',
    },
    {
      key: 'validity',
      label: t('Validity'),
      value: (r) => r.validity,
      kind: 'status',
      facet: true,
    },
  ];
  return (
    <DataTable
      listKey="certificates"
      title={t('Certificates')}
      rows={list.data}
      error={list.error}
      columns={columns}
      rowKey={(r) => r.id}
      onOpen={(r) => go(`/certificates/${r.id}`)}
      userId={currentUserId() ?? undefined}
      presets={[
        { name: 'Expiring or expired', state: { filters: { validity: ['expiring', 'expired'] } } },
        { name: 'By kind', state: { group: 'kind' } },
      ]}
      empty={t('No certificates yet. Add the ISO 9001 certificate first.')}
      actions={
        canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> {t('New certificate')}
          </button>
        )
      }
      intro={
        adding && (
          <CertificateForm
            onDone={(cid) => (cid ? go(`/certificates/${cid}`) : setAdding(false))}
          />
        )
      }
    />
  );
}

function CertificateForm({ cert, onDone }: { cert?: Cert; onDone: (id?: string) => void }) {
  const people = usePeople();
  const products =
    useApi<{ id: string; sku: string; name: string }[]>(
      can('engineering.products.read') ? '/products?status=active' : null,
    ).data ?? [];
  const [f, setF] = useState({
    kind: cert?.kind ?? 'management_system',
    standard: cert?.standard ?? 'ISO 9001:2015',
    title: cert?.title ?? '',
    certificateNo: cert?.certificate_no ?? '',
    issuer: cert?.issuer ?? '',
    scope: cert?.scope ?? '',
    productId: cert?.product_id ?? '',
    productFamily: cert?.product_family ?? '',
    score: cert?.score ?? '',
    issuedOn: cert?.issued_on?.slice(0, 10) ?? '',
    expiresOn: cert?.expires_on?.slice(0, 10) ?? '',
    surveillanceMonths: cert?.surveillance_months ? String(cert.surveillance_months) : '12',
    nextSurveillance: cert?.next_surveillance?.slice(0, 10) ?? '',
    ownerId: cert?.owner_id ?? '',
    notes: cert?.notes ?? '',
  });
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  const kindDefaults: Record<string, Partial<typeof f>> = {
    management_system: { standard: 'ISO 9001:2015', surveillanceMonths: '12' },
    product: { standard: 'CE', surveillanceMonths: '' },
    icv: { standard: 'ICV', surveillanceMonths: '' },
    other: { standard: '', surveillanceMonths: '' },
  };
  return (
    <Card title={cert ? t('Edit certificate') : t('New certificate')}>
      <div className="grid">
        <Field label={t('Kind')}>
          <select
            value={f.kind}
            onChange={(e) =>
              setF({ ...f, kind: e.target.value, ...(cert ? {} : kindDefaults[e.target.value]) })
            }
          >
            <option value="management_system">{t('Management system (ISO)')}</option>
            <option value="product">{t('Product (CE, RoHS, UL…)')}</option>
            <option value="icv">{t('In-Country Value (ICV)')}</option>
            <option value="other">{t('Other')}</option>
          </select>
        </Field>
        <Field label={t('Standard')}>
          <input value={f.standard} onChange={set('standard')} />
        </Field>
        <Field label={t('Title')} wide>
          <input value={f.title} onChange={set('title')} />
        </Field>
        <Field label={t('Certificate number')}>
          <input value={f.certificateNo} onChange={set('certificateNo')} />
        </Field>
        <Field label={t('Issued by')}>
          <input value={f.issuer} onChange={set('issuer')} />
        </Field>
        {f.kind === 'product' && (
          <>
            <Field label={t('Product')}>
              <select value={f.productId} onChange={set('productId')}>
                <option value="">–</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.sku} {p.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('or product family')}>
              <input value={f.productFamily} placeholder="LAWN" onChange={set('productFamily')} />
            </Field>
          </>
        )}
        {f.kind === 'icv' && (
          <Field label={t('ICV score (%)')}>
            <input value={f.score} inputMode="decimal" onChange={set('score')} />
          </Field>
        )}
        <Field label={t('Issued on')}>
          <input type="date" value={f.issuedOn} onChange={set('issuedOn')} />
        </Field>
        <Field label={t('Expires on')}>
          <input type="date" value={f.expiresOn} onChange={set('expiresOn')} />
        </Field>
        {f.kind === 'management_system' && (
          <>
            <Field label={t('Surveillance every (months)')}>
              <input
                value={f.surveillanceMonths}
                inputMode="numeric"
                onChange={set('surveillanceMonths')}
              />
            </Field>
            <Field label={t('Next surveillance audit')}>
              <input type="date" value={f.nextSurveillance} onChange={set('nextSurveillance')} />
            </Field>
          </>
        )}
        <Field label={t('Owner')}>
          <PersonSelect
            value={f.ownerId}
            onChange={(v) => setF({ ...f, ownerId: v })}
            people={people}
          />
        </Field>
        <Field label={t('Scope')} wide>
          <textarea rows={2} value={f.scope} onChange={set('scope')} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || f.title.length < 2 || f.standard.length < 2}
          onClick={() =>
            action.run(async () => {
              const body = {
                kind: f.kind,
                standard: f.standard,
                title: f.title,
                certificateNo: f.certificateNo || null,
                issuer: f.issuer || null,
                scope: f.scope || null,
                productId: f.kind === 'product' ? f.productId || null : null,
                productFamily: f.kind === 'product' ? f.productFamily || null : null,
                score: f.kind === 'icv' ? f.score || null : null,
                issuedOn: f.issuedOn || null,
                expiresOn: f.expiresOn || null,
                surveillanceMonths:
                  f.kind === 'management_system' && f.surveillanceMonths
                    ? Number(f.surveillanceMonths)
                    : null,
                nextSurveillance:
                  f.kind === 'management_system' ? f.nextSurveillance || null : null,
                ownerId: f.ownerId || null,
                notes: f.notes || null,
              };
              const c = cert
                ? await patch<{ id: string }>(`/quality/certificates/${cert.id}`, body)
                : await post<{ id: string }>('/quality/certificates', body);
              onDone(c.id);
            })
          }
        >
          {t('Save')}
        </button>
        <button onClick={() => onDone()}>{t('Cancel')}</button>
      </div>
    </Card>
  );
}

export function CertificatePage({ id, canManage }: { id: string; canManage: boolean }) {
  const cert = useApi<Cert>(`/quality/certificates/${id}`);
  const action = useAction();
  const [editing, setEditing] = useState(false);
  if (!cert.data) return <ErrorText error={cert.error} />;
  const c = cert.data;
  const run = (fn: () => Promise<unknown>) => action.run(() => fn().then(cert.reload));
  const setStatus = (status: string, question: string) =>
    run(async () => {
      const reason = status === 'active' ? '' : await ask(question, { required: true });
      if (reason === null) return;
      await post(`/quality/certificates/${id}/status`, { status, reason: reason || null });
    });
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/certificates">← Certificates</Link>
        <h2>
          {c.code} {c.standard}
        </h2>
        <Status value={c.validity} />
        <span className="grow" />
        {canManage && <button onClick={() => setEditing(true)}>{t('Edit / renew')}</button>}
        <UploadButton
          entityType="certificate"
          entityId={c.id}
          label={c.file_id ? t('Replace copy') : t('Attach copy')}
          onDone={() => void cert.reload()}
        />
        {c.file_id && (
          <button onClick={() => action.run(() => openPdf(`/documents/${c.file_id}/content`))}>
            {t('Open copy')}
          </button>
        )}
        {canManage && c.status === 'active' && (
          <button onClick={() => setStatus('suspended', t('Why is it suspended?'))}>
            {t('Suspended')}
          </button>
        )}
        {canManage && c.status === 'active' && (
          <button onClick={() => setStatus('superseded', t('Replaced by which certificate?'))}>
            {t('Superseded')}
          </button>
        )}
        {canManage && c.status !== 'active' && (
          <button onClick={() => setStatus('active', '')}>{t('Reinstate')}</button>
        )}
      </div>
      <ErrorText error={action.error} />
      {editing && (
        <CertificateForm
          cert={c}
          onDone={() => {
            setEditing(false);
            void cert.reload();
          }}
        />
      )}
      <div className="cols">
        <Card title={c.title}>
          <dl>
            <dt>{t('Kind')}</dt>
            <dd>{t(labelOf(c.kind))}</dd>
            <dt>{t('Certificate number')}</dt>
            <dd>{c.certificate_no ?? '–'}</dd>
            <dt>{t('Issued by')}</dt>
            <dd>{c.issuer ?? '–'}</dd>
            {(c.sku || c.product_family) && (
              <>
                <dt>{t('Covers')}</dt>
                <dd>
                  {c.sku ? `${c.sku} ${c.product_name}` : `${t('Family')} ${c.product_family}`}
                </dd>
              </>
            )}
            {c.score && (
              <>
                <dt>{t('ICV score')}</dt>
                <dd>{Number(c.score)}%</dd>
              </>
            )}
            <dt>{t('Issued on')}</dt>
            <dd>{date(c.issued_on)}</dd>
            <dt>{t('Expires on')}</dt>
            <dd>{date(c.expires_on)}</dd>
            {c.surveillance_months && (
              <>
                <dt>{t('Surveillance')}</dt>
                <dd>
                  {t('every {n} months, next {date}', {
                    n: c.surveillance_months,
                    date: date(c.next_surveillance),
                  })}
                </dd>
              </>
            )}
            <dt>{t('Owner')}</dt>
            <dd>{c.owner_name ?? '–'}</dd>
            {c.status_reason && (
              <>
                <dt>{t('Status note')}</dt>
                <dd>{c.status_reason}</dd>
              </>
            )}
          </dl>
          {c.scope && <p>{c.scope}</p>}
        </Card>
        <Card title={t('Audits')}>
          {c.audits?.length ? (
            <ul className="plain">
              {c.audits.map((a) => (
                <li key={a.id}>
                  <Link to={`/quality-audits/${a.id}`}>{a.number}</Link> {a.title} ·{' '}
                  {date(a.planned_date)} <Status value={a.status} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('No audits recorded for this certificate.')}</p>
          )}
        </Card>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Audits
// ---------------------------------------------------------------------------

interface AuditRow {
  id: string;
  number: string;
  kind: string;
  standard: string;
  title: string;
  process_area: string | null;
  planned_date: string;
  lead_auditor_name: string | null;
  external_auditor: string | null;
  auditee_name: string | null;
  supplier_name: string | null;
  status: string;
  findings: number;
  open_findings: number;
}
interface AuditFull extends AuditRow {
  scope: string | null;
  iso_clauses: string[];
  conducted_on: string | null;
  summary: string | null;
  certificate_id: string | null;
  certificate_code: string | null;
  lead_auditor_id: string | null;
  auditee_id: string | null;
  supplier_id: string | null;
  findings_list?: never;
  findings_rows?: never;
}
interface Finding {
  id: string;
  line_no: number;
  kind: string;
  clause: string | null;
  description: string;
  evidence: string | null;
  capa_id: string | null;
  capa_number: string | null;
  capa_status: string | null;
  status: string;
}

export function AuditList({ canManage }: { canManage: boolean }) {
  const list = useApi<AuditRow[]>('/quality/audits');
  const [adding, setAdding] = useState(false);
  const columns: Column<AuditRow>[] = [
    { key: 'number', label: t('Audit'), value: (r) => r.number },
    { key: 'kind', label: t('Kind'), value: (r) => t(labelOf(r.kind)), facet: true },
    { key: 'title', label: t('Title'), value: (r) => r.title },
    {
      key: 'area',
      label: t('Process'),
      value: (r) => r.process_area ?? r.supplier_name ?? '',
      facet: true,
    },
    { key: 'date', label: t('Planned'), value: (r) => r.planned_date, kind: 'date' },
    {
      key: 'auditor',
      label: t('Auditor'),
      value: (r) => r.lead_auditor_name ?? r.external_auditor ?? '',
      facet: true,
    },
    { key: 'findings', label: t('Findings'), value: (r) => r.findings, kind: 'number' },
    { key: 'open', label: t('Open findings'), value: (r) => r.open_findings, kind: 'number' },
    { key: 'status', label: t('Status'), value: (r) => r.status, kind: 'status', facet: true },
  ];
  return (
    <DataTable
      listKey="quality-audits"
      title={t('Audit programme')}
      rows={list.data}
      error={list.error}
      columns={columns}
      rowKey={(r) => r.id}
      onOpen={(r) => go(`/quality-audits/${r.id}`)}
      userId={currentUserId() ?? undefined}
      presets={[
        { name: 'Planned', state: { filters: { status: ['planned', 'in_progress'] } } },
        { name: 'By kind', state: { group: 'kind' } },
      ]}
      empty={t('No audits planned. Plan internal audits to cover every process once a year.')}
      actions={
        canManage && (
          <button className="primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> {t('Plan an audit')}
          </button>
        )
      }
      intro={
        adding && (
          <AuditForm onDone={(aid) => (aid ? go(`/quality-audits/${aid}`) : setAdding(false))} />
        )
      }
    />
  );
}

function AuditForm({ onDone }: { onDone: (id?: string) => void }) {
  const people = usePeople();
  const certs = useApi<Cert[]>('/quality/certificates?kind=management_system').data ?? [];
  const suppliers =
    useApi<{ id: string; code: string; name: string }[]>(
      can('procurement.suppliers.read') ? '/suppliers' : null,
    ).data ?? [];
  const [f, setF] = useState({
    kind: 'internal',
    title: '',
    processArea: '',
    isoClauses: '',
    plannedDate: '',
    leadAuditorId: '',
    auditeeId: '',
    externalAuditor: '',
    certificateId: '',
    supplierId: '',
    scope: '',
  });
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  const external = ['certification', 'surveillance', 'recertification'].includes(f.kind);
  return (
    <Card title={t('Plan an audit')}>
      <div className="grid">
        <Field label={t('Kind')}>
          <select value={f.kind} onChange={set('kind')}>
            {[
              'internal',
              'surveillance',
              'recertification',
              'certification',
              'supplier',
              'customer',
            ].map((k) => (
              <option key={k} value={k}>
                {t(labelOf(k))}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('Title')} wide>
          <input value={f.title} onChange={set('title')} />
        </Field>
        <Field label={t('Date')}>
          <input type="date" value={f.plannedDate} onChange={set('plannedDate')} />
        </Field>
        {f.kind === 'supplier' ? (
          <Field label={t('Supplier')}>
            <select value={f.supplierId} onChange={set('supplierId')}>
              <option value="">–</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.code} {s.name}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <Field label={t('Process')}>
            <input value={f.processArea} onChange={set('processArea')} />
          </Field>
        )}
        <Field label={t('ISO clauses')}>
          <input value={f.isoClauses} placeholder="8.4, 8.5" onChange={set('isoClauses')} />
        </Field>
        {external ? (
          <>
            <Field label={t('Certification body')}>
              <input value={f.externalAuditor} onChange={set('externalAuditor')} />
            </Field>
            <Field label={t('Certificate')}>
              <select value={f.certificateId} onChange={set('certificateId')}>
                <option value="">–</option>
                {certs.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code} {c.standard}
                  </option>
                ))}
              </select>
            </Field>
          </>
        ) : (
          <Field label={t('Lead auditor')}>
            <PersonSelect
              value={f.leadAuditorId}
              onChange={(v) => setF({ ...f, leadAuditorId: v })}
              people={people}
            />
          </Field>
        )}
        <Field label={t('Process owner (auditee)')}>
          <PersonSelect
            value={f.auditeeId}
            onChange={(v) => setF({ ...f, auditeeId: v })}
            people={people}
          />
        </Field>
        <Field label={t('Scope')} wide>
          <input value={f.scope} onChange={set('scope')} />
        </Field>
      </div>
      <ErrorText error={action.error} />
      <div className="buttons">
        <button
          className="primary"
          disabled={action.busy || f.title.length < 3 || !f.plannedDate}
          onClick={() =>
            action.run(async () => {
              const a = await post<{ id: string }>('/quality/audits', {
                kind: f.kind,
                title: f.title,
                plannedDate: f.plannedDate,
                processArea: f.processArea || null,
                isoClauses: f.isoClauses
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
                leadAuditorId: external ? null : f.leadAuditorId || null,
                auditeeId: f.auditeeId || null,
                externalAuditor: external ? f.externalAuditor || null : null,
                certificateId: external ? f.certificateId || null : null,
                supplierId: f.kind === 'supplier' ? f.supplierId || null : null,
                scope: f.scope || null,
              });
              onDone(a.id);
            })
          }
        >
          {t('Plan')}
        </button>
        <button onClick={() => onDone()}>{t('Cancel')}</button>
      </div>
    </Card>
  );
}

export function AuditPage({ id, canManage }: { id: string; canManage: boolean }) {
  const audit = useApi<Omit<AuditFull, 'findings'> & { findings: Finding[] }>(
    `/quality/audits/${id}`,
  );
  const action = useAction();
  const [finding, setFinding] = useState({
    kind: 'minor_nc',
    clause: '',
    description: '',
    evidence: '',
  });
  const [capaFor, setCapaFor] = useState<Finding | null>(null);
  if (!audit.data) return <ErrorText error={audit.error} />;
  const a = audit.data;
  const run = (fn: () => Promise<unknown>) => action.run(() => fn().then(audit.reload));
  return (
    <section className="page">
      <div className="toolbar">
        <Link to="/quality-audits">← Audit programme</Link>
        <h2>
          {a.number}: {a.title}
        </h2>
        <Status value={a.status} />
        <span className="grow" />
        {canManage && a.status === 'planned' && (
          <button
            className="primary"
            onClick={() => run(() => post(`/quality/audits/${id}/start`))}
          >
            {t('Start audit')}
          </button>
        )}
        {canManage && a.status === 'in_progress' && (
          <button
            className="primary"
            onClick={() =>
              run(async () => {
                const summary = await ask(t('Audit summary'), { required: true });
                if (summary) await post(`/quality/audits/${id}/complete`, { summary });
              })
            }
          >
            {t('Complete audit')}
          </button>
        )}
        {canManage && a.status === 'completed' && (
          <button
            className="primary"
            onClick={() => run(() => post(`/quality/audits/${id}/close`))}
          >
            {t('Close audit')}
          </button>
        )}
        {canManage && a.status === 'planned' && (
          <button
            onClick={() =>
              run(async () => {
                const reason = await ask(t('Why cancel this audit?'), { required: true });
                if (reason) await post(`/quality/audits/${id}/cancel`, { reason });
              })
            }
          >
            {t('Cancel')}
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      {capaFor && (
        <NewCapa
          finding={{ id: capaFor.id, description: capaFor.description, auditTitle: a.title }}
          onDone={(cid) => (cid ? go(`/capas/${cid}`) : setCapaFor(null))}
        />
      )}
      <Card title={t('Audit')}>
        <dl>
          <dt>{t('Kind')}</dt>
          <dd>
            {t(labelOf(a.kind))} · {a.standard}
          </dd>
          <dt>{t('Planned')}</dt>
          <dd>
            {date(a.planned_date)}
            {a.conducted_on ? ` · ${t('held')} ${date(a.conducted_on)}` : ''}
          </dd>
          <dt>{t('Auditor')}</dt>
          <dd>{a.lead_auditor_name ?? a.external_auditor ?? '–'}</dd>
          <dt>{t('Auditee')}</dt>
          <dd>{a.auditee_name ?? '–'}</dd>
          {a.process_area && (
            <>
              <dt>{t('Process')}</dt>
              <dd>{a.process_area}</dd>
            </>
          )}
          {a.supplier_name && (
            <>
              <dt>{t('Supplier')}</dt>
              <dd>{a.supplier_name}</dd>
            </>
          )}
          {a.certificate_code && (
            <>
              <dt>{t('Certificate')}</dt>
              <dd>
                <Link to={`/certificates/${a.certificate_id}`}>{a.certificate_code}</Link>
              </dd>
            </>
          )}
          <dt>{t('ISO clauses')}</dt>
          <dd>{a.iso_clauses.join(', ') || '–'}</dd>
        </dl>
        {a.scope && <p>{a.scope}</p>}
        {a.summary && <p className="muted">{a.summary}</p>}
      </Card>
      <Card title={t('Findings')}>
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>{t('Kind')}</th>
              <th>{t('Clause')}</th>
              <th>{t('Finding')}</th>
              <th>{t('CAPA')}</th>
              <th>{t('Status')}</th>
            </tr>
          </thead>
          <tbody>
            {a.findings.map((f) => (
              <tr key={f.id}>
                <td>{f.line_no}</td>
                <td>
                  <Status value={f.kind} />
                </td>
                <td>{f.clause ?? '–'}</td>
                <td>
                  {f.description}
                  {f.evidence && <div className="muted">{f.evidence}</div>}
                </td>
                <td>
                  {f.capa_id ? (
                    <Link to={`/capas/${f.capa_id}`}>{f.capa_number ?? ''}</Link>
                  ) : ['major_nc', 'minor_nc'].includes(f.kind) && canManage ? (
                    <button onClick={() => setCapaFor(f)}>{t('Raise CAPA')}</button>
                  ) : (
                    '–'
                  )}
                </td>
                <td>
                  <Status value={f.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {canManage && ['in_progress', 'completed'].includes(a.status) && (
          <div className="grid">
            <Field label={t('Kind')}>
              <select
                value={finding.kind}
                onChange={(e) => setFinding({ ...finding, kind: e.target.value })}
              >
                <option value="major_nc">{t('Major nonconformity')}</option>
                <option value="minor_nc">{t('Minor nonconformity')}</option>
                <option value="observation">{t('Observation')}</option>
                <option value="opportunity">{t('Opportunity for improvement')}</option>
              </select>
            </Field>
            <Field label={t('Clause')}>
              <input
                value={finding.clause}
                onChange={(e) => setFinding({ ...finding, clause: e.target.value })}
              />
            </Field>
            <Field label={t('Finding')} wide>
              <input
                value={finding.description}
                onChange={(e) => setFinding({ ...finding, description: e.target.value })}
              />
            </Field>
            <Field label={t('Evidence')} wide>
              <input
                value={finding.evidence}
                onChange={(e) => setFinding({ ...finding, evidence: e.target.value })}
              />
            </Field>
            <div className="buttons">
              <button
                disabled={finding.description.trim().length < 3}
                onClick={() =>
                  run(async () => {
                    await post(`/quality/audits/${id}/findings`, {
                      kind: finding.kind,
                      clause: finding.clause || null,
                      description: finding.description,
                      evidence: finding.evidence || null,
                    });
                    setFinding({ kind: 'minor_nc', clause: '', description: '', evidence: '' });
                  })
                }
              >
                {t('Add finding')}
              </button>
            </div>
          </div>
        )}
      </Card>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Supplier ratings
// ---------------------------------------------------------------------------

interface SupplierRating {
  id: string;
  code: string;
  name: string;
  status: string;
  category: string | null;
  country: string | null;
  quality_status: string;
  quality_score: string | null;
  quality_evaluated_on: string | null;
  quality_next_review: string | null;
  spend_12m: string;
  ncrs_12m: number;
  review_due: boolean;
}
interface SupplierFacts {
  period_from: string;
  period_to: string;
  metrics: {
    orders: number;
    spend_aed: string;
    receipts: number;
    on_time_pct: number | null;
    reject_pct: number | null;
    ncrs: number;
    major_ncrs: number;
    ncr_cost_aed: string;
  };
  suggested: { delivery: number | null; quality: number | null };
  history: {
    id: string;
    number: string;
    evaluated_on: string;
    total_score: string;
    result: string;
    kind: string;
    override_reason: string | null;
    evaluated_by_name: string;
  }[];
}
interface QualitySettings {
  supplier_criteria: { code: string; label: string; weight: number }[];
  supplier_approved_min: string;
  supplier_conditional_min: string;
  [k: string]: unknown;
}

export function SupplierRatings({ canEvaluate }: { canEvaluate: boolean }) {
  const list = useApi<SupplierRating[]>('/quality/suppliers');
  const [open, setOpen] = useState<SupplierRating | null>(null);
  const columns: Column<SupplierRating>[] = [
    { key: 'code', label: t('Code'), value: (r) => r.code },
    { key: 'name', label: t('Supplier'), value: (r) => r.name },
    {
      key: 'country',
      label: t('Country'),
      value: (r) => r.country ?? '',
      facet: true,
      hidden: true,
    },
    {
      key: 'spend',
      label: t('Spend 12 months (AED)'),
      value: (r) => Number(r.spend_12m),
      kind: 'money',
    },
    { key: 'ncrs', label: t('NCRs 12 months'), value: (r) => r.ncrs_12m, kind: 'number' },
    {
      key: 'score',
      label: t('Score'),
      value: (r) => (r.quality_score === null ? null : Number(r.quality_score)),
      kind: 'number',
    },
    { key: 'evaluated', label: t('Evaluated'), value: (r) => r.quality_evaluated_on, kind: 'date' },
    {
      key: 'next',
      label: t('Next review'),
      value: (r) => r.quality_next_review,
      kind: 'date',
      render: (r) => (
        <span className={r.review_due ? 'bad-text' : ''}>{date(r.quality_next_review)}</span>
      ),
    },
    {
      key: 'quality',
      label: t('Quality status'),
      value: (r) => r.quality_status,
      kind: 'status',
      facet: true,
    },
  ];
  return (
    <DataTable
      listKey="supplier-ratings"
      title={t('Supplier evaluation')}
      rows={list.data}
      error={list.error}
      columns={columns}
      rowKey={(r) => r.id}
      onOpen={(r) => setOpen(r)}
      userId={currentUserId() ?? undefined}
      presets={[
        {
          name: 'In use, not evaluated',
          state: { filters: { quality: ['not_evaluated'] }, sort: { key: 'spend', dir: 'desc' } },
        },
        {
          name: 'Conditional or disapproved',
          state: { filters: { quality: ['conditional', 'disapproved'] } },
        },
      ]}
      empty={t('No suppliers.')}
      intro={
        open && (
          <Evaluation
            key={open.id}
            supplier={open}
            canEvaluate={canEvaluate}
            onClose={() => setOpen(null)}
            onSaved={() => void list.reload()}
          />
        )
      }
    />
  );
}

function Evaluation({
  supplier,
  canEvaluate,
  onClose,
  onSaved,
}: {
  supplier: SupplierRating;
  canEvaluate: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const facts = useApi<SupplierFacts>(`/quality/suppliers/${supplier.id}`);
  const settings = useApi<QualitySettings>('/quality/settings').data;
  const [scores, setScores] = useState<Record<string, string>>({});
  const [override, setOverride] = useState({ result: '', reason: '', notes: '' });
  const action = useAction();
  if (!facts.data || !settings) return <ErrorText error={facts.error} />;
  const f = facts.data;
  const value = (code: string) =>
    scores[code] ??
    (code === 'delivery' && f.suggested.delivery !== null
      ? String(f.suggested.delivery)
      : code === 'quality' && f.suggested.quality !== null
        ? String(f.suggested.quality)
        : '');
  const criteria = settings.supplier_criteria;
  const complete = criteria.every((c) => value(c.code) !== '');
  const total = complete
    ? criteria.reduce((s, c) => s + Number(value(c.code)) * c.weight, 0) / 100
    : null;
  const byScore =
    total === null
      ? null
      : total >= Number(settings.supplier_approved_min)
        ? 'approved'
        : total >= Number(settings.supplier_conditional_min)
          ? 'conditional'
          : 'disapproved';
  return (
    <Card
      title={`${supplier.code} ${supplier.name}`}
      actions={
        <>
          <Status value={supplier.quality_status} />
          <button onClick={onClose}>{t('Close')}</button>
        </>
      }
    >
      <p className="muted">
        {t('ERP record {from} to {to}', { from: date(f.period_from), to: date(f.period_to) })}:{' '}
        {t('{n} orders', { n: f.metrics.orders })}, {money(f.metrics.spend_aed, 'AED')},{' '}
        {t('on time {p}', {
          p: f.metrics.on_time_pct === null ? '–' : `${f.metrics.on_time_pct}%`,
        })}
        ,{' '}
        {t('rejected {p}', { p: f.metrics.reject_pct === null ? '–' : `${f.metrics.reject_pct}%` })}
        , {t('{n} NCRs', { n: f.metrics.ncrs })}
      </p>
      {canEvaluate && (
        <>
          <div className="grid">
            {criteria.map((c) => (
              <Field key={c.code} label={`${c.label} (${c.weight}%)`}>
                <input
                  inputMode="numeric"
                  placeholder="0–100"
                  value={value(c.code)}
                  onChange={(e) => setScores({ ...scores, [c.code]: e.target.value })}
                />
              </Field>
            ))}
            <Field label={t('Result')}>
              <select
                value={override.result}
                onChange={(e) => setOverride({ ...override, result: e.target.value })}
              >
                <option value="">
                  {byScore ? `${t('By score')}: ${t(labelOf(byScore))}` : t('By score')}
                </option>
                <option value="approved">{t('Approved')}</option>
                <option value="conditional">{t('Conditional')}</option>
                <option value="disapproved">{t('Disapproved')}</option>
              </select>
            </Field>
            {override.result && override.result !== byScore && (
              <Field label={t('Reason for a different result')} wide>
                <input
                  value={override.reason}
                  onChange={(e) => setOverride({ ...override, reason: e.target.value })}
                />
              </Field>
            )}
            <Field label={t('Notes / conditions')} wide>
              <input
                value={override.notes}
                onChange={(e) => setOverride({ ...override, notes: e.target.value })}
              />
            </Field>
          </div>
          <p>
            {t('Score')}: <b>{total === null ? '–' : total.toFixed(1)}</b>{' '}
            <span className="muted">
              {t('approved from {a}, conditional from {c}', {
                a: Number(settings.supplier_approved_min),
                c: Number(settings.supplier_conditional_min),
              })}
            </span>
          </p>
          <ErrorText error={action.error} />
          <div className="buttons">
            <button
              className="primary"
              disabled={!complete || action.busy}
              onClick={() =>
                action.run(async () => {
                  await post(`/quality/suppliers/${supplier.id}/evaluations`, {
                    scores: criteria.map((c) => ({ code: c.code, score: Number(value(c.code)) })),
                    result: override.result || null,
                    overrideReason: override.reason || null,
                    notes: override.notes || null,
                  });
                  toast(t('Evaluation saved'));
                  await facts.reload();
                  onSaved();
                })
              }
            >
              {t('Save evaluation')}
            </button>
          </div>
        </>
      )}
      {!!f.history.length && (
        <table>
          <thead>
            <tr>
              <th>{t('Evaluation')}</th>
              <th>{t('Date')}</th>
              <th>{t('By')}</th>
              <th className="num">{t('Score')}</th>
              <th>{t('Result')}</th>
            </tr>
          </thead>
          <tbody>
            {f.history.map((h) => (
              <tr key={h.id}>
                <td>{h.number}</td>
                <td>{date(h.evaluated_on)}</td>
                <td>{h.evaluated_by_name}</td>
                <td className="num">{Number(h.total_score).toFixed(1)}</td>
                <td>
                  <Status value={h.result} />
                  {h.override_reason && <span className="muted"> {h.override_reason}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

/** Quality's flag on a purchase order (ISO 9001 8.4). */
export function SupplierQualityFlag({
  flag,
}: {
  flag?: { quality_status: string; message: string | null } | null;
}) {
  if (!flag?.message) return null;
  return (
    <p className={flag.quality_status === 'disapproved' ? 'error' : 'warning'}>
      <Status value={flag.quality_status} /> {t(flag.message)}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

interface FullSettings {
  doc_review_months: number;
  doc_review_warn_days: number;
  capa_required_severities: string[];
  capa_due_days: number;
  capa_effectiveness_days: number;
  auto_ncr_on_rejection: boolean;
  supplier_criteria: { code: string; label: string; weight: number }[];
  supplier_approved_min: string;
  supplier_conditional_min: string;
  supplier_review_months: number;
  po_disapproved_supplier: 'block' | 'warn';
  cert_warn_days: number[];
  surveillance_warn_days: number;
  audit_warn_days: number;
}

export function QualitySettingsPage({ canManage }: { canManage: boolean }) {
  const s = useApi<FullSettings>('/quality/settings');
  const [f, setF] = useState<FullSettings | null>(null);
  const action = useAction();
  if (!s.data) return <ErrorText error={s.error} />;
  const v = f ?? s.data;
  const n = (k: keyof FullSettings) => (e: { target: { value: string } }) =>
    setF({ ...v, [k]: Number(e.target.value) });
  return (
    <section className="page">
      <div className="toolbar">
        <h2>{t('Quality settings')}</h2>
        <span className="grow" />
        {canManage && f && (
          <button
            className="primary"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                await patch('/quality/settings', {
                  docReviewMonths: v.doc_review_months,
                  docReviewWarnDays: v.doc_review_warn_days,
                  capaRequiredSeverities: v.capa_required_severities,
                  capaDueDays: v.capa_due_days,
                  capaEffectivenessDays: v.capa_effectiveness_days,
                  autoNcrOnRejection: v.auto_ncr_on_rejection,
                  supplierCriteria: v.supplier_criteria,
                  supplierApprovedMin: String(v.supplier_approved_min),
                  supplierConditionalMin: String(v.supplier_conditional_min),
                  supplierReviewMonths: v.supplier_review_months,
                  poDisapprovedSupplier: v.po_disapproved_supplier,
                  certWarnDays: v.cert_warn_days,
                  surveillanceWarnDays: v.surveillance_warn_days,
                  auditWarnDays: v.audit_warn_days,
                });
                setF(null);
                await s.reload();
                toast(t('Saved'));
              })
            }
          >
            {t('Save')}
          </button>
        )}
      </div>
      <ErrorText error={action.error} />
      <fieldset disabled={!canManage} className="plain">
        <div className="cols">
          <Card title={t('Documents and CAPA')}>
            <div className="grid">
              <Field label={t('Review documents every (months)')}>
                <input
                  value={v.doc_review_months}
                  inputMode="numeric"
                  onChange={n('doc_review_months')}
                />
              </Field>
              <Field label={t('Warn before review (days)')}>
                <input
                  value={v.doc_review_warn_days}
                  inputMode="numeric"
                  onChange={n('doc_review_warn_days')}
                />
              </Field>
              <Field label={t('CAPA due after (days)')}>
                <input value={v.capa_due_days} inputMode="numeric" onChange={n('capa_due_days')} />
              </Field>
              <Field label={t('Effectiveness check after (days)')}>
                <input
                  value={v.capa_effectiveness_days}
                  inputMode="numeric"
                  onChange={n('capa_effectiveness_days')}
                />
              </Field>
              <Field label={t('NCRs that need a CAPA')} wide>
                <span className="buttons inline">
                  {['minor', 'major', 'critical'].map((sev) => (
                    <label key={sev}>
                      <input
                        type="checkbox"
                        checked={v.capa_required_severities.includes(sev)}
                        onChange={(e) =>
                          setF({
                            ...v,
                            capa_required_severities: e.target.checked
                              ? [...v.capa_required_severities, sev]
                              : v.capa_required_severities.filter((x) => x !== sev),
                          })
                        }
                      />{' '}
                      {t(labelOf(sev))}
                    </label>
                  ))}
                </span>
              </Field>
              <Field label={t('Open an NCR when goods are rejected at receiving')} wide>
                <input
                  type="checkbox"
                  checked={v.auto_ncr_on_rejection}
                  onChange={(e) => setF({ ...v, auto_ncr_on_rejection: e.target.checked })}
                />
              </Field>
            </div>
          </Card>
          <Card title={t('Certificates and audits')}>
            <div className="grid">
              <Field label={t('Warn before certificate expiry (days)')} wide>
                <input
                  value={v.cert_warn_days.join(', ')}
                  onChange={(e) =>
                    setF({
                      ...v,
                      cert_warn_days: e.target.value
                        .split(',')
                        .map((x) => Number(x.trim()))
                        .filter((x) => Number.isInteger(x) && x >= 0),
                    })
                  }
                />
              </Field>
              <Field label={t('Warn before surveillance audit (days)')}>
                <input
                  value={v.surveillance_warn_days}
                  inputMode="numeric"
                  onChange={n('surveillance_warn_days')}
                />
              </Field>
              <Field label={t('Warn before an audit (days)')}>
                <input
                  value={v.audit_warn_days}
                  inputMode="numeric"
                  onChange={n('audit_warn_days')}
                />
              </Field>
            </div>
          </Card>
        </div>
        <Card title={t('Supplier evaluation')}>
          <div className="grid">
            {v.supplier_criteria.map((c, i) => (
              <Field key={c.code} label={c.label}>
                <input
                  value={c.weight}
                  inputMode="numeric"
                  onChange={(e) =>
                    setF({
                      ...v,
                      supplier_criteria: v.supplier_criteria.map((x, j) =>
                        j === i ? { ...x, weight: Number(e.target.value) } : x,
                      ),
                    })
                  }
                />
              </Field>
            ))}
            <Field label={t('Approved from score')}>
              <input
                value={v.supplier_approved_min}
                inputMode="decimal"
                onChange={(e) => setF({ ...v, supplier_approved_min: e.target.value })}
              />
            </Field>
            <Field label={t('Conditional from score')}>
              <input
                value={v.supplier_conditional_min}
                inputMode="decimal"
                onChange={(e) => setF({ ...v, supplier_conditional_min: e.target.value })}
              />
            </Field>
            <Field label={t('Re-evaluate every (months)')}>
              <input
                value={v.supplier_review_months}
                inputMode="numeric"
                onChange={n('supplier_review_months')}
              />
            </Field>
            <Field label={t('PO to a disapproved supplier')}>
              <select
                value={v.po_disapproved_supplier}
                onChange={(e) =>
                  setF({ ...v, po_disapproved_supplier: e.target.value as 'block' | 'warn' })
                }
              >
                <option value="block">{t('Refuse')}</option>
                <option value="warn">{t('Allow with a warning')}</option>
              </select>
            </Field>
          </div>
          <p className="muted">
            {t('Weights must add up to 100 (now {n}).', {
              n: v.supplier_criteria.reduce((s2, c) => s2 + c.weight, 0),
            })}
          </p>
        </Card>
      </fieldset>
    </section>
  );
}
