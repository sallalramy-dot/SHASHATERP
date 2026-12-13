import { useState } from 'react';
import { api } from './api';
import { ask, toast } from './feedback';
import { OpenInExcel, useOneDriveChanges } from './OneDrive';
import { Card, ErrorText, Status, date, money, post, useAction, useApi } from './ui';

/**
 * The quote's costing sheet in OneDrive (QUO-1, DOC-1; rules agreed with
 * Rami on 3 Dec 2026). The ERP is the master record: every save rewrites
 * the ERP's copy of the costing sheet in the deal's folder, and the PDF the
 * customer received is saved there too. A sheet saved in Excel never changes
 * the quote by itself: it waits here until someone compares it with the
 * quote and imports it (the quote then needs approval again) or dismisses it.
 */

interface Write {
  kind: 'costing_sheet' | 'quote_pdf';
  status: 'pending' | 'done';
  attempts: number;
  last_error: string | null;
  next_attempt_at: string;
  path: string | null;
  web_url: string | null;
  done_at: string | null;
  revision: number;
}
export interface SheetState {
  connected: boolean;
  copy: {
    path: string;
    web_url: string | null;
    written_at: string;
    revision: number;
    current: boolean;
  } | null;
  writes: Write[];
  edit: {
    id: string;
    source: 'erp_copy' | 'workbook';
    path: string | null;
    saved_at: string | null;
    found_at: string;
  } | null;
  workbook: { path: string; web_url: string | null } | null;
  deal_folder: { path: string; web_url: string | null } | null;
}

/** The sheet's state, refreshed when OneDrive reports a change to its files. */
export function useQuoteSheet(id: string, number: string) {
  const sheet = useApi<SheetState>(`/quotations/${id}/sheet`);
  useOneDriveChanges((e) => {
    const s = sheet.data;
    if (
      !s ||
      e.number === number ||
      s.writes.some((w) => w.status === 'pending') ||
      e.path === s.copy?.path ||
      e.path === s.workbook?.path ||
      (!!s.deal_folder && e.path.startsWith(`${s.deal_folder.path}/`))
    )
      void sheet.reload();
  });
  return sheet;
}
export type QuoteSheet = ReturnType<typeof useQuoteSheet>;

/** Beside the quote's number: its costing copy in Excel and the deal's folder. */
export function SheetLinks({ sheet, canCost }: { sheet: QuoteSheet; canCost: boolean }) {
  const s = sheet.data;
  if (!s?.connected) return null;
  return (
    <span className="toolbar-group">
      {canCost && s.copy?.web_url && (
        <OpenInExcel webUrl={s.copy.web_url} path={s.copy.path} label="Costing workbook" />
      )}{' '}
      {s.deal_folder?.web_url && (
        <a
          className="link"
          href={s.deal_folder.web_url}
          target="_blank"
          rel="noopener noreferrer"
          title={s.deal_folder.path}
        >
          Deal folder
        </a>
      )}
    </span>
  );
}

interface FieldChange {
  field: string;
  label: string;
  before: string | null;
  after: string | null;
}
interface SheetDiff {
  edit: NonNullable<SheetState['edit']>;
  quote: { id: string; number: string; revision: number; status: string };
  target: { kind: 'this' | 'new_revision' | null; reason: string };
  held: string | null;
  changed: boolean;
  rates: FieldChange[];
  notes: string[];
  options: {
    id: string;
    name: string;
    tab: string | null;
    header: FieldChange[];
    lines: {
      kind: 'added' | 'removed' | 'changed';
      id: string | null;
      model: string | null;
      description: string;
      changes: FieldChange[];
    }[];
    before_net: string;
    after_net: string | null;
    error: string | null;
  }[];
}

const shown = (v: string | null) => (v === null || v === '' ? '(none)' : v);
const fileName = (p: string | null) => (p ? p.split('/').pop() : null);

/**
 * What the person sees of the sheet on the quote: a sheet saved in Excel
 * waiting to be compared, and a costing copy OneDrive refused to take.
 */
export function SheetPanel({
  sheet,
  quoteId,
  canCost,
  canManage,
  onQuote,
}: {
  sheet: QuoteSheet;
  quoteId: string;
  canCost: boolean;
  canManage: boolean;
  /** The quote after an import (it may be a new revision). */
  onQuote: (q: { id: string }) => void;
}) {
  const action = useAction();
  const [diff, setDiff] = useState<SheetDiff | null>(null);
  const s = sheet.data;
  if (!s?.connected) return null;
  const failed = s.writes.find((w) => w.status === 'pending' && w.last_error);
  const compare = () =>
    action.run(async () => setDiff(await api<SheetDiff>(`/quotations/${quoteId}/sheet/edit`)));
  const importIt = () =>
    action.run(async () => {
      const q = await post<{ id: string; number: string; revision: number }>(
        `/quotations/${quoteId}/sheet/edit/import`,
        { editId: s.edit!.id },
      );
      setDiff(null);
      toast(
        q.id === quoteId
          ? 'Imported: the quote follows the sheet'
          : `Imported into Rev ${q.revision} (a new draft)`,
      );
      await sheet.reload();
      onQuote(q);
    });
  const dismiss = async () => {
    const note = await ask('Keep the quote as it is?', {
      label: "Why the sheet's changes are not taken",
      required: true,
      multiline: true,
      confirm: "Keep the ERP's figures",
      body: (
        <p>
          The costing copy in OneDrive is written again from the quote. The sheet saved in Excel
          stays in the file&apos;s version history.
        </p>
      ),
    });
    if (!note) return;
    await action.run(async () => {
      await post(`/quotations/${quoteId}/sheet/edit/dismiss`, { editId: s.edit!.id, note });
      setDiff(null);
      toast("Dismissed: the quote keeps the ERP's figures");
      await sheet.reload();
    });
  };
  return (
    <>
      {s.edit && (
        <div className="warning">
          <p>
            <strong>The costing sheet was saved in Excel</strong>
            {s.edit.saved_at && <> on {date(s.edit.saved_at)}</>} (
            {s.edit.source === 'erp_copy' ? 'the costing copy' : 'the old workbook'}
            {s.edit.path && <span title={s.edit.path}>: {fileName(s.edit.path)}</span>}). The quote
            keeps the ERP&apos;s figures until someone compares the sheet with it and imports the
            changes.
          </p>
          {canCost ? (
            <div className="toolbar">
              {!diff && (
                <button onClick={() => void compare()} disabled={action.busy}>
                  Compare with the quote
                </button>
              )}
              {canManage && (
                <button onClick={() => void dismiss()} disabled={action.busy}>
                  Keep the ERP&apos;s figures
                </button>
              )}
            </div>
          ) : (
            <p className="muted">Someone with access to costs compares and imports it.</p>
          )}
          {diff && (
            <SheetDiffView
              diff={diff}
              busy={action.busy}
              canImport={canManage}
              onImport={() => void importIt()}
              onClose={() => setDiff(null)}
            />
          )}
          <ErrorText error={action.error} />
        </div>
      )}
      {failed && (
        <div className="warning">
          <p>
            <strong>
              {failed.kind === 'quote_pdf'
                ? 'The PDF sent to the customer is not in the deal folder yet.'
                : 'The costing copy in OneDrive is not up to date.'}
            </strong>{' '}
            {failed.last_error} The ERP tries again by itself (attempt {failed.attempts}, next{' '}
            {new Date(failed.next_attempt_at).toLocaleTimeString()}).
          </p>
          {canManage && (
            <button
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  sheet.setData(await post<SheetState>(`/quotations/${quoteId}/sheet/write`));
                })
              }
            >
              Write now
            </button>
          )}
          {!s.edit && <ErrorText error={action.error} />}
        </div>
      )}
    </>
  );
}

function SheetDiffView({
  diff,
  busy,
  canImport,
  onImport,
  onClose,
}: {
  diff: SheetDiff;
  busy: boolean;
  canImport: boolean;
  onImport: () => void;
  onClose: () => void;
}) {
  const blocked =
    diff.held ??
    (diff.target.kind ? null : diff.target.reason) ??
    (diff.options.some((o) => o.error) ? 'Correct the sheet first: see the errors below.' : null) ??
    (diff.changed ? null : "The sheet has the same figures as the quote: keep the ERP's figures.");
  return (
    <div className="sheet-diff">
      {diff.rates.length > 0 && (
        <p>
          Exchange rates:{' '}
          {diff.rates.map((r) => `${r.label} ${shown(r.before)} → ${shown(r.after)}`).join('; ')}
        </p>
      )}
      <table>
        <thead>
          <tr>
            <th>Option</th>
            <th>What changes</th>
            <th className="num">Net now</th>
            <th className="num">Net after import</th>
          </tr>
        </thead>
        <tbody>
          {diff.options.map((o) => (
            <tr key={o.id}>
              <td>
                {o.name}
                {o.tab === null && <div className="muted">No tab in the sheet: stays as it is</div>}
              </td>
              <td>
                {o.error && <p className="error">{o.error}</p>}
                {!o.header.length && !o.lines.length && !o.error && (
                  <span className="muted">No change</span>
                )}
                <ul className="plain">
                  {o.header.map((c) => (
                    <li key={c.field}>
                      {c.label}: {shown(c.before)} → {shown(c.after)}
                    </li>
                  ))}
                  {o.lines.map((l, i) => (
                    <li key={`${l.id ?? 'new'}-${i}`}>
                      <strong>
                        {l.kind === 'added'
                          ? 'Added'
                          : l.kind === 'removed'
                            ? 'Removed'
                            : 'Changed'}
                      </strong>{' '}
                      {[l.model, l.description].filter(Boolean).join(' · ')}
                      {l.kind === 'changed' && (
                        <span className="muted">
                          {' '}
                          (
                          {l.changes
                            .map((c) => `${c.label} ${shown(c.before)} → ${shown(c.after)}`)
                            .join('; ')}
                          )
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </td>
              <td className="num">{money(o.before_net)}</td>
              <td className="num">{o.after_net === null ? '—' : money(o.after_net)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {diff.notes.length > 0 && (
        <ul className="muted">
          {diff.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
      <p>
        {diff.quote.number} Rev {diff.quote.revision} is <Status value={diff.quote.status} />.{' '}
        {blocked ?? diff.target.reason}
      </p>
      <div className="toolbar">
        {canImport && (
          <button className="primary" disabled={busy || !!blocked} onClick={onImport}>
            Import the changes
          </button>
        )}
        <button disabled={busy} onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

interface ReviewRow {
  id: string;
  number: string;
  revision: number;
  status: string;
  project_name: string;
  customer: string;
  quoted: string;
  placeholder: boolean;
  workbook: string | null;
  tabs: { tab: string; ex_works: string | null; delivered: string | null }[];
  reason: string | null;
}

/**
 * Quotes whose costing workbook was held back because no tab matches what
 * was quoted (many workbooks were copied from an older quote and still carry
 * its tabs). Pick the tab that is this quote, or link the workbook as it is.
 */
export function WorkbookReview() {
  const rows = useApi<ReviewRow[]>('/quotations/workbook-review');
  const action = useAction();
  const [open, setOpen] = useState(false);
  if (rows.error) return null; // No costing permission.
  const list = rows.data ?? [];
  const link = (r: ReviewRow, tab: string | null) =>
    action.run(async () => {
      await post(`/quotations/${r.id}/workbook-link`, { tab });
      toast(
        tab ? `${r.number} now has the lines of tab ${tab}` : `${r.number} linked to its workbook`,
      );
      await rows.reload();
    });
  return (
    <Card
      title={`Quotes to check against their workbook (${list.length})`}
      actions={
        list.length > 0 && <button onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}</button>
      }
    >
      <p className="muted">
        The workbook of these quotes has no tab whose total matches what was quoted, often because
        it was copied from another quote. Pick the tab that is this quote (its lines replace the
        one-line quote), or link the workbook as it is so Excel opens from the quote.
      </p>
      <ErrorText error={action.error} />
      {open && (
        <table>
          <thead>
            <tr>
              <th>Quote</th>
              <th>Status</th>
              <th>Customer / project</th>
              <th className="num">Quoted</th>
              <th>Workbook tabs (AED, ex works)</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.id}>
                <td>
                  <a href={`#/quotations/${r.id}`}>{r.number}</a>
                  {r.revision > 0 && <span className="muted"> Rev {r.revision}</span>}
                </td>
                <td>
                  <Status value={r.status} />
                </td>
                <td>
                  {r.customer}
                  <div className="muted">{r.project_name}</div>
                </td>
                <td className="num">{money(r.quoted)}</td>
                <td>
                  {r.tabs.map((t) => (
                    <button
                      key={t.tab}
                      className="link"
                      disabled={action.busy}
                      title={`Use tab ${t.tab} for this quote`}
                      onClick={() => void link(r, t.tab)}
                    >
                      {t.tab}: {money(t.ex_works ?? t.delivered)}
                    </button>
                  ))}
                </td>
                <td>
                  <button disabled={action.busy} onClick={() => void link(r, null)}>
                    Link as it is
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
