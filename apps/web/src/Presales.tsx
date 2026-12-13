import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, authHeaders, can } from './api';
import { confirmAction, toast } from './feedback';
import { t } from './i18n';
import { Icon } from './icons';
import { useSheetKeys } from './sheet';
import { Card, date, ErrorText, Field, go, Link, post, useApi } from './ui';

/**
 * Pre-sales: the requirements record of a deal, files and drawings
 * on records, and technical / commercial proposals filled from a quotation.
 * These are what a person uses to prepare an offer today, and what an
 * assistant would read and draft later, through the same permissions.
 */

// ---------------------------------------------------------------------------
// Requirements
// ---------------------------------------------------------------------------

interface ReqItem {
  description: string;
  quantity?: string;
  unit?: string;
  width_m?: string;
  height_m?: string;
  pixel_pitch_mm?: string;
  brightness_nits?: string;
  notes?: string;
}
interface ReqData {
  scope?: string;
  site?: string;
  environment?: 'indoor' | 'outdoor' | 'semi_outdoor' | 'mixed';
  viewing_distance_m?: string;
  deadline?: string;
  budget_aed?: string;
  decision_makers?: string;
  constraints?: string;
  exclusions?: string;
  notes?: string;
  items?: ReqItem[];
  source_documents?: string[];
}
interface Requirements {
  id: string | null;
  data: ReqData;
  status: 'draft' | 'confirmed';
  source: 'person' | 'assistant';
  version: number;
  updated_at: string | null;
  confirmed_at: string | null;
  updated_by_name: string | null;
  confirmed_by_name: string | null;
}

const ITEM_FIELDS: { key: keyof ReqItem; label: string; num?: boolean; width?: number }[] = [
  { key: 'description', label: 'Item', width: 220 },
  { key: 'quantity', label: 'Qty', num: true, width: 70 },
  { key: 'unit', label: 'Unit', width: 60 },
  { key: 'width_m', label: 'Width (m)', num: true, width: 90 },
  { key: 'height_m', label: 'Height (m)', num: true, width: 90 },
  { key: 'pixel_pitch_mm', label: 'Pitch (mm)', num: true, width: 90 },
  { key: 'brightness_nits', label: 'Nits', num: true, width: 80 },
  { key: 'notes', label: 'Notes', width: 200 },
];

/** Drop empty fields so the record only holds what was given. */
function clean(d: ReqData): ReqData {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) {
    if (k === 'items') {
      const items = (v as ReqItem[])
        .map((i) =>
          Object.fromEntries(
            Object.entries(i)
              .map(([a, b]) => [a, typeof b === 'string' ? b.trim().replace(/,/g, '') : b])
              .filter(([, b]) => b !== '' && b !== undefined),
          ),
        )
        .filter((i) => i.description);
      out.items = items;
    } else if (typeof v === 'string' ? v.trim() !== '' : v !== undefined) out[k] = v;
  }
  return out as ReqData;
}

/**
 * The requirements record of a deal. An opportunity's record (from before
 * deals took over) is shown read-only.
 */
export function RequirementsCard({
  dealId,
  opportunityId,
  canEdit,
}: {
  dealId?: string;
  opportunityId?: string;
  canEdit: boolean;
}) {
  const base = dealId
    ? `/tenders/${dealId}/requirements`
    : `/opportunities/${opportunityId}/requirements`;
  // Opportunities are history: their requirements are read-only.
  const editable = canEdit && !!dealId;
  const { data: req, error, reload } = useApi<Requirements>(base);
  const [draft, setDraft] = useState<ReqData | null>(null);
  const [busy, setBusy] = useState(false);
  const table = useRef<HTMLTableElement>(null);
  const editing = draft !== null;
  useSheetKeys(table, {
    enabled: editing,
    onExtraRows: (rows, startCol) =>
      setDraft((d) =>
        d
          ? {
              ...d,
              items: [
                ...(d.items ?? []),
                ...rows.map((r) => {
                  const item: ReqItem = { description: '' };
                  r.forEach((v, i) => {
                    const f = ITEM_FIELDS[startCol + i];
                    if (f) item[f.key] = v;
                  });
                  return item;
                }),
              ],
            }
          : d,
      ),
  });
  if (!req) return <ErrorText error={error} />;

  const d = draft ?? req.data;
  const items = d.items ?? [];
  const set = (patch: Partial<ReqData>) => setDraft((x) => ({ ...(x ?? req.data), ...patch }));
  const setItem = (i: number, patch: Partial<ReqItem>) =>
    setDraft((x) => {
      const base = x ?? req.data;
      return {
        ...base,
        items: (base.items ?? []).map((it, j) => (j === i ? { ...it, ...patch } : it)),
      };
    });

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      await api(base, {
        method: 'PUT',
        body: JSON.stringify({ version: req.version, data: clean(draft) }),
      });
      setDraft(null);
      await reload();
      toast(t('Requirements saved'), 'ok');
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  const confirm = async () => {
    if (
      !(await confirmAction(t('Confirm these requirements?'), {
        body: t(
          'Confirming says the customer agreed this is what they need. Quotations and proposals are prepared from it. A later change makes it a draft again.',
        ),
        confirm: t('Confirm'),
      }))
    )
      return;
    try {
      await post(`${base}/confirm`, {
        version: req.version,
      });
      await reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const ro = !editing;
  const text = (k: keyof ReqData, label: string, opts: { rows?: number; wide?: boolean } = {}) => (
    <Field label={t(label)}>
      {opts.rows ? (
        <textarea
          rows={opts.rows}
          value={(d[k] as string) ?? ''}
          disabled={ro}
          onChange={(e) => set({ [k]: e.target.value })}
        />
      ) : (
        <input
          value={(d[k] as string) ?? ''}
          disabled={ro}
          onChange={(e) => set({ [k]: e.target.value })}
        />
      )}
    </Field>
  );

  return (
    <Card
      title={
        <>
          {t('Requirements')}{' '}
          {req.version > 0 && (
            <span className={`req-status ${req.status}`}>
              {req.status === 'confirmed' ? t('Confirmed') : t('Draft')}
            </span>
          )}
        </>
      }
      actions={
        editable &&
        (editing ? (
          <>
            <button onClick={() => setDraft(null)} disabled={busy}>
              {t('Cancel')}
            </button>
            <button className="primary" onClick={save} disabled={busy}>
              {t('Save')}
            </button>
          </>
        ) : (
          <>
            {req.version > 0 && req.status === 'draft' && (
              <button onClick={confirm}>
                <Icon name="check" size={15} /> {t('Confirm')}
              </button>
            )}
            <button className={req.version ? '' : 'primary'} onClick={() => setDraft(req.data)}>
              {req.version ? t('Edit') : t('Capture requirements')}
            </button>
          </>
        ))
      }
    >
      {req.source === 'assistant' && req.status === 'draft' && (
        <div className="sheet-hint">
          <Icon name="sparkle" size={15} />
          <span>{t('Drafted by the assistant. Check every line before confirming.')}</span>
        </div>
      )}
      {req.version === 0 && !editing ? (
        <p className="muted">
          {t(
            'What the customer needs: scope, site, sizes and specifications, deadline and budget. Quotations and proposals are prepared from it.',
          )}
        </p>
      ) : (
        <>
          <div className="grid req-grid">
            {text('scope', 'Scope', { rows: 3 })}
            {text('site', 'Site / location')}
            <Field label={t('Environment')}>
              <select
                value={d.environment ?? ''}
                disabled={ro}
                onChange={(e) =>
                  set({ environment: (e.target.value || undefined) as ReqData['environment'] })
                }
              >
                <option value="">–</option>
                <option value="indoor">{t('Indoor')}</option>
                <option value="outdoor">{t('Outdoor')}</option>
                <option value="semi_outdoor">{t('Semi-outdoor')}</option>
                <option value="mixed">{t('Mixed')}</option>
              </select>
            </Field>
            {text('viewing_distance_m', 'Viewing distance (m)')}
            <Field label={t('Needed by')}>
              <input
                type="date"
                value={d.deadline ?? ''}
                disabled={ro}
                onChange={(e) => set({ deadline: e.target.value || undefined })}
              />
            </Field>
            {text('budget_aed', 'Budget (AED)')}
            {text('decision_makers', 'Decision makers')}
            {text('constraints', 'Constraints (power, access, structure)', { rows: 2 })}
            {text('exclusions', 'Excluded / by the customer', { rows: 2 })}
          </div>
          <div className="dt-scroll">
            <table className="dt req-items" ref={table}>
              <thead>
                <tr>
                  {ITEM_FIELDS.map((f) => (
                    <th key={f.key} className={f.num ? 'num' : ''} style={{ minWidth: f.width }}>
                      {t(f.label)}
                    </th>
                  ))}
                  {editing && <th />}
                </tr>
              </thead>
              <tbody>
                {items.map((it, i) => (
                  <tr key={i}>
                    {ITEM_FIELDS.map((f) => (
                      <td key={f.key} className={f.num ? 'num' : ''}>
                        {editing ? (
                          <input
                            className="sheet-cell"
                            value={it[f.key] ?? ''}
                            aria-label={t(f.label)}
                            inputMode={f.num ? 'decimal' : undefined}
                            onChange={(e) => setItem(i, { [f.key]: e.target.value })}
                          />
                        ) : (
                          (it[f.key] ?? '')
                        )}
                      </td>
                    ))}
                    {editing && (
                      <td>
                        <button
                          className="icon"
                          aria-label={t('Remove')}
                          onClick={() => set({ items: items.filter((_, j) => j !== i) })}
                        >
                          ×
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
                {!items.length && (
                  <tr>
                    <td colSpan={ITEM_FIELDS.length + 1} className="muted">
                      {t('No items yet.')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {editing && (
            <div className="buttons">
              <button onClick={() => set({ items: [...items, { description: '' }] })}>
                <Icon name="plus" size={15} /> {t('Add item')}
              </button>
              <span className="muted small">
                {t('Tip: paste rows from Excel into the first cell; extra rows are added.')}
              </span>
            </div>
          )}
          {text('notes', 'Notes', { rows: 3 })}
          {req.version > 0 && (
            <p className="muted small">
              {t('Version {v}, saved {date} by {name}', {
                v: req.version,
                date: req.updated_at ? date(req.updated_at) : '',
                name: req.updated_by_name ?? '',
              })}
              {req.confirmed_at &&
                ` · ${t('confirmed {date} by {name}', {
                  date: date(req.confirmed_at),
                  name: req.confirmed_by_name ?? '',
                })}`}
            </p>
          )}
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Files and drawings on a record
// ---------------------------------------------------------------------------

interface DocumentRow {
  id: string;
  document_key: string;
  version: number;
  category: string | null;
  file_name: string;
  content_type: string;
  size_bytes: string;
  uploaded_by_name: string;
  created_at: string;
}

const CATEGORIES = [
  { value: 'drawing', label: 'Drawing' },
  { value: 'rfq', label: 'RFQ / tender' },
  { value: 'datasheet', label: 'Datasheet' },
  { value: 'proposal', label: 'Proposal' },
  { value: 'contract', label: 'Contract / PO' },
  { value: 'tc_certificate', label: 'T&C / SAT certificate' },
  { value: 'handover_certificate', label: 'Handover certificate' },
  { value: 'dlp_certificate', label: 'Final acceptance (end of DLP)' },
  { value: 'fat_report', label: 'FAT report' },
  { value: 'photo', label: 'Site photo' },
  { value: 'other', label: 'Other' },
];
const size = (b: string) => {
  const n = Number(b);
  return n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
};

async function download(doc: DocumentRow) {
  const res = await fetch(`/api/v1/documents/${doc.id}/content`, {
    headers: await authHeaders(),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.message ?? `Download failed (${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = doc.file_name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/**
 * Files on a record, grouped by document with their revisions: drawings,
 * RFQs, datasheets, photos. A new revision keeps the old ones.
 */
export function RecordFiles({ entityType, entityId }: { entityType: string; entityId: string }) {
  const readable = can('documents.read');
  const { data, error, reload } = useApi<DocumentRow[]>(
    readable ? `/documents?entityType=${entityType}&entityId=${entityId}` : null,
  );
  const [category, setCategory] = useState('drawing');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const canUpload = can('documents.upload');
  if (!readable) return null;

  const upload = async (files: FileList | null, documentKey?: string, cat?: string | null) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      for (const f of Array.from(files)) {
        const form = new FormData();
        form.append('file', f);
        if (documentKey) {
          if (cat) form.append('category', cat);
          await api(`/documents/keys/${documentKey}/versions`, { method: 'POST', body: form });
        } else {
          form.append('entityType', entityType);
          form.append('entityId', entityId);
          form.append('category', category);
          await api('/documents', { method: 'POST', body: form });
        }
      }
      await reload();
      toast(documentKey ? t('New revision uploaded') : t('Uploaded'), 'ok');
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  // Newest version first within each document.
  const groups = new Map<string, DocumentRow[]>();
  for (const d of data ?? [])
    groups.set(d.document_key, [...(groups.get(d.document_key) ?? []), d]);
  const docs = [...groups.values()].map((v) => v.sort((a, b) => b.version - a.version));

  return (
    <Card
      title={t('Files and drawings')}
      actions={
        canUpload && (
          <>
            <select
              aria-label={t('Kind of file')}
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              {CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {t(c.label)}
                </option>
              ))}
            </select>
            <label className="button upload">
              <Icon name="upload" size={15} /> {busy ? t('Uploading…') : t('Upload')}
              <input
                type="file"
                multiple
                hidden
                disabled={busy}
                onChange={(e) => {
                  void upload(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
          </>
        )
      }
    >
      <ErrorText error={error} />
      {data && !docs.length && (
        <p className="muted">
          {t(
            'Drawings, RFQs, datasheets and site photos for this record. Each upload keeps its revisions.',
          )}
        </p>
      )}
      {docs.length > 0 && (
        <ul className="files">
          {docs.map(([latest, ...older]) => (
            <Fragment key={latest!.document_key}>
              <li>
                <Icon name={latest!.category === 'drawing' ? 'grid' : 'download'} size={16} />
                <button
                  className="link"
                  onClick={() => download(latest!).catch((e) => toast(e.message, 'bad'))}
                >
                  {latest!.file_name}
                </button>
                <span className="tag">
                  {t(CATEGORIES.find((c) => c.value === latest!.category)?.label ?? 'File')}
                </span>
                <span className="tag">Rev {latest!.version}</span>
                <span className="muted small">
                  {size(latest!.size_bytes)} · {date(latest!.created_at)} ·{' '}
                  {latest!.uploaded_by_name}
                </span>
                <span className="grow" />
                {older.length > 0 && (
                  <button
                    className="link small"
                    onClick={() =>
                      setOpen(open === latest!.document_key ? null : latest!.document_key)
                    }
                  >
                    {t('{n} earlier', { n: older.length })}
                  </button>
                )}
                {canUpload && (
                  <label className="link small file-rev">
                    {t('New revision')}
                    <input
                      type="file"
                      hidden
                      onChange={(e) => {
                        void upload(e.target.files, latest!.document_key, latest!.category);
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}
              </li>
              {open === latest!.document_key &&
                older.map((o) => (
                  <li key={o.id} className="older">
                    <span />
                    <button
                      className="link"
                      onClick={() => download(o).catch((e) => toast(e.message, 'bad'))}
                    >
                      {o.file_name}
                    </button>
                    <span className="tag">Rev {o.version}</span>
                    <span className="muted small">
                      {size(o.size_bytes)} · {date(o.created_at)} · {o.uploaded_by_name}
                    </span>
                  </li>
                ))}
            </Fragment>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

interface Template {
  id: string;
  kind: 'technical' | 'commercial';
  name: string;
  body: string;
  is_active: boolean;
  updated_at: string;
  updated_by_name: string;
}
interface Rendered {
  title: string;
  kind: string;
  markdown: string;
  requirements_status: 'draft' | 'confirmed' | null;
  unknown_placeholders: string[];
  empty_placeholders: string[];
}

/** Inline Markdown: **bold**, *italic*, `code`, and [[missing?]] markers. */
function inline(s: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[\[[a-z_.]+\?\]\])/g;
  let last = 0;
  for (const m of s.matchAll(re)) {
    if (m.index! > last) out.push(s.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(<strong key={m.index}>{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith('[['))
      out.push(
        <mark key={m.index} className="missing">
          {tok.slice(2, -3)}
        </mark>,
      );
    else if (tok.startsWith('`')) out.push(<code key={m.index}>{tok.slice(1, -1)}</code>);
    else out.push(<em key={m.index}>{tok.slice(1, -1)}</em>);
    last = m.index! + tok.length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

/** A small, safe Markdown renderer (headings, lists, tables, paragraphs). */
export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r/g, '').split('\n');
  const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1]!.length;
      const Tag = `h${Math.min(level + 1, 5)}` as 'h2';
      blocks.push(<Tag key={i}>{inline(h[2]!)}</Tag>);
      i++;
      continue;
    }
    if (line.trim().startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('|')) {
        const cells = lines[i]!.trim()
          .replace(/^\||\|$/g, '')
          .split(/(?<!\\)\|/)
          .map((c) => c.trim().replace(/\\\|/g, '|'));
        if (!cells.every((c) => /^:?-{3,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      const [head, ...body] = rows;
      blocks.push(
        <table key={i} className="md-table">
          {head && (
            <thead>
              <tr>
                {head.map((c, j) => (
                  <th key={j}>{inline(c)}</th>
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {body.map((r, k) => (
              <tr key={k}>
                {r.map((c, j) => (
                  <td key={j} className={/^[\d,.\s]+(EA|m|%)?$/.test(c) ? 'num' : ''}>
                    {inline(c)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!))
        items.push(lines[i++]!.replace(/^\s*[-*]\s+/, ''));
      blocks.push(
        <ul key={i}>
          {items.map((it, k) => (
            <li key={k}>{inline(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#|\||\s*[-*]\s)/.test(lines[i]!))
      para.push(lines[i++]!);
    blocks.push(
      <p key={i}>
        {para.map((p, k) => (
          <Fragment key={k}>
            {k > 0 && <br />}
            {inline(p)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return <div className="md">{blocks}</div>;
}

/** "Proposal" menu on a quotation: pick a template, open the filled proposal. */
export function ProposalButton({ quotationId }: { quotationId: string }) {
  const [open, setOpen] = useState(false);
  const { data } = useApi<{ templates: Template[] }>(open ? '/proposal-templates' : null);
  return (
    <span className="pop-wrap">
      <button onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name="sparkle" size={15} /> {t('Proposal')}
      </button>
      {open && (
        <div className="pop end" role="menu" onMouseLeave={() => setOpen(false)}>
          {!data && <p className="muted small">{t('Loading…')}</p>}
          {data?.templates
            .filter((x) => x.is_active)
            .map((x) => (
              <button
                key={x.id}
                role="menuitem"
                onClick={() => go(`/proposals/${quotationId}/${x.id}`)}
              >
                {x.name}
                <span className="muted small">
                  {' '}
                  · {x.kind === 'technical' ? t('Technical') : t('Commercial')}
                </span>
              </button>
            ))}
          {can('sales.settings.manage') && (
            <button role="menuitem" onClick={() => go('/proposal-templates')}>
              {t('Edit templates…')}
            </button>
          )}
        </div>
      )}
    </span>
  );
}

/** A filled proposal, ready to print or save as PDF, or copy into Word. */
export function ProposalPage({
  quotationId,
  templateId,
}: {
  quotationId: string;
  templateId: string;
}) {
  const { data, error } = useApi<Rendered>(`/quotations/${quotationId}/proposal/${templateId}`);
  if (!data) return <ErrorText error={error} />;
  const copy = async () => {
    await navigator.clipboard.writeText(data.markdown);
    toast(t('Copied as text'), 'ok');
  };
  const missing = [...data.unknown_placeholders, ...data.empty_placeholders];
  return (
    <section className="page proposal-page">
      <div className="toolbar no-print">
        <Link to={`/quotations/${quotationId}`}>← {t('Back to the quotation')}</Link>
        <span className="grow" />
        <button onClick={copy}>{t('Copy text')}</button>
        <button className="primary" onClick={() => window.print()}>
          {t('Print or save as PDF')}
        </button>
      </div>
      {(missing.length > 0 || data.requirements_status !== 'confirmed') && (
        <div className="sheet-hint no-print">
          <Icon name="sparkle" size={15} />
          <span>
            {data.requirements_status === null
              ? t('The deal has no requirements yet, so those parts are empty.')
              : data.requirements_status === 'draft'
                ? t('The requirements are still a draft.')
                : ''}{' '}
            {missing.length > 0 &&
              t('Highlighted parts need filling in: {list}.', { list: missing.join(', ') })}
          </span>
        </div>
      )}
      <article className="proposal">
        <Markdown text={data.markdown} />
      </article>
    </section>
  );
}

/** Edit the proposal templates (sales settings managers). */
export function ProposalTemplatesPage({ canManage }: { canManage: boolean }) {
  const { data, error, reload } = useApi<{
    templates: Template[];
    placeholders: Record<string, string>;
  }>('/proposal-templates');
  const [sel, setSel] = useState<string | null>(null);
  const [draft, setDraft] = useState<Partial<Template> | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (data && !sel && data.templates[0]) setSel(data.templates[0].id);
  }, [data, sel]);
  if (!data) return <ErrorText error={error} />;
  const current = data.templates.find((x) => x.id === sel) ?? null;
  const d = draft ?? current ?? null;
  const save = async () => {
    if (!draft) return;
    try {
      if (draft.id) {
        await api(`/proposal-templates/${draft.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: draft.name,
            kind: draft.kind,
            body: draft.body,
            is_active: draft.is_active,
          }),
        });
      } else {
        const r = await post<{ id: string }>('/proposal-templates', {
          name: draft.name,
          kind: draft.kind,
          body: draft.body ?? '',
        });
        setSel(r.id);
      }
      setDraft(null);
      await reload();
      toast(t('Template saved'), 'ok');
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  const insert = (key: string) => {
    if (!d || !canManage) return;
    const el = area.current;
    const body = d.body ?? '';
    const at = el?.selectionStart ?? body.length;
    setDraft({ ...d, body: `${body.slice(0, at)}{{${key}}}${body.slice(at)}` });
  };
  return (
    <section className="page">
      <div className="toolbar">
        <h2>{t('Proposal templates')}</h2>
        <span className="grow" />
        {canManage && (
          <button
            onClick={() => {
              setSel(null);
              setDraft({
                name: t('New template'),
                kind: 'technical',
                body: '# {{project.name}}\n',
              });
            }}
          >
            <Icon name="plus" size={15} /> {t('New template')}
          </button>
        )}
      </div>
      <p className="muted">
        {t(
          'Templates are written in Markdown (# heading, **bold**, - list, | table |). Placeholders in {{double braces}} are filled from the quotation and the deal requirements. Proposals never show costs or margins.',
        )}
      </p>
      <div className="tpl-layout">
        <nav className="tpl-list">
          {data.templates.map((x) => (
            <button
              key={x.id}
              className={x.id === sel ? 'on' : ''}
              onClick={() => {
                setDraft(null);
                setSel(x.id);
              }}
            >
              <b>{x.name}</b>
              <span className="muted small">
                {x.kind === 'technical' ? t('Technical') : t('Commercial')}
                {!x.is_active && ` · ${t('inactive')}`}
              </span>
            </button>
          ))}
        </nav>
        {d && (
          <div className="tpl-edit">
            <div className="grid">
              <Field label={t('Name')}>
                <input
                  value={d.name ?? ''}
                  disabled={!canManage}
                  onChange={(e) => setDraft({ ...d, name: e.target.value })}
                />
              </Field>
              <Field label={t('Kind')}>
                <select
                  value={d.kind}
                  disabled={!canManage}
                  onChange={(e) => setDraft({ ...d, kind: e.target.value as Template['kind'] })}
                >
                  <option value="technical">{t('Technical')}</option>
                  <option value="commercial">{t('Commercial')}</option>
                </select>
              </Field>
              {d.id && (
                <Field label={t('In use')}>
                  <select
                    value={d.is_active ? 'yes' : 'no'}
                    disabled={!canManage}
                    onChange={(e) => setDraft({ ...d, is_active: e.target.value === 'yes' })}
                  >
                    <option value="yes">{t('Yes')}</option>
                    <option value="no">{t('No')}</option>
                  </select>
                </Field>
              )}
            </div>
            <textarea
              ref={area}
              className="tpl-body"
              rows={22}
              value={d.body ?? ''}
              disabled={!canManage}
              onChange={(e) => setDraft({ ...d, body: e.target.value })}
            />
            <div className="chips">
              {Object.entries(data.placeholders).map(([k, label]) => (
                <button
                  key={k}
                  className="chip"
                  title={label}
                  disabled={!canManage}
                  onClick={() => insert(k)}
                >
                  {`{{${k}}}`}
                </button>
              ))}
            </div>
            {canManage && (
              <div className="buttons end">
                {draft && <button onClick={() => setDraft(null)}>{t('Cancel')}</button>}
                <button className="primary" disabled={!draft} onClick={save}>
                  {t('Save template')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
