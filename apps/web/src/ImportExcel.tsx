import { useState } from 'react';
import { downloadXlsx, readXlsx } from './excel';
import { toast } from './feedback';
import { t } from './i18n';
import { Icon } from './icons';

/**
 * Import records from Excel: download a template, choose a file, check the
 * preview, then create each row through the normal API so every rule,
 * permission and audit entry applies. Rows that fail are listed with the
 * reason and can be downloaded, fixed and imported again.
 */

export interface ImportField {
  key: string;
  label: string;
  required?: boolean;
  /** Other header spellings accepted for this column. */
  aliases?: string[];
  kind?: 'text' | 'number';
  example?: string;
}

type Row = Record<string, string>;
interface Result {
  row: Row;
  ok: boolean;
  message?: string;
}

const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function ImportExcel({
  title,
  fields,
  create,
  onDone,
  templateName,
}: {
  title: string;
  fields: ImportField[];
  /** Create one record; throw to report the row as failed. */
  create: (row: Row) => Promise<unknown>;
  onDone: () => void;
  templateName: string;
}) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [unknown, setUnknown] = useState<string[]>([]);
  const [results, setResults] = useState<Result[] | null>(null);
  const [progress, setProgress] = useState(0);
  const [running, setRunning] = useState(false);

  const reset = () => {
    setRows(null);
    setResults(null);
    setUnknown([]);
    setProgress(0);
  };

  const template = () =>
    downloadXlsx(
      templateName,
      title,
      fields.map((f) => ({ label: f.label + (f.required ? ' *' : '') })),
      [fields.map((f) => f.example ?? '')],
    );

  const choose = async (file: File | undefined) => {
    if (!file) return;
    reset();
    try {
      const { headers, rows: raw } = await readXlsx(file);
      const map = headers.map((h) => {
        const c = clean(h.replace('*', ''));
        return fields.find(
          (f) =>
            clean(f.label) === c || clean(f.key) === c || f.aliases?.some((a) => clean(a) === c),
        );
      });
      setUnknown(headers.filter((_, i) => !map[i] && headers[i]));
      const missing = fields.filter((f) => f.required && !map.includes(f));
      if (missing.length)
        throw new Error(
          t('The file needs these columns: {cols}', {
            cols: missing.map((m) => m.label).join(', '),
          }),
        );
      setRows(
        raw.map((r) => {
          const out: Row = {};
          map.forEach((f, i) => {
            if (f && r[i] !== undefined && r[i] !== '') out[f.key] = r[i];
          });
          return out;
        }),
      );
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const problem = (r: Row) => {
    const miss = fields.filter((f) => f.required && !r[f.key]);
    if (miss.length) return t('Missing {cols}', { cols: miss.map((m) => m.label).join(', ') });
    const bad = fields.filter(
      (f) => f.kind === 'number' && r[f.key] && Number.isNaN(Number(r[f.key])),
    );
    if (bad.length) return t('Not a number: {cols}', { cols: bad.map((m) => m.label).join(', ') });
    return null;
  };

  const run = async () => {
    if (!rows) return;
    setRunning(true);
    const out: Result[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const p = problem(r);
      if (p) out.push({ row: r, ok: false, message: p });
      else
        try {
          await create(r);
          out.push({ row: r, ok: true });
        } catch (e) {
          out.push({ row: r, ok: false, message: (e as Error).message });
        }
      setProgress(i + 1);
    }
    setResults(out);
    setRunning(false);
    const ok = out.filter((r) => r.ok).length;
    toast(t('{ok} of {n} rows imported', { ok, n: out.length }), ok === out.length ? 'ok' : 'info');
    if (ok) onDone();
  };

  const failed = results?.filter((r) => !r.ok) ?? [];
  const used = fields.filter((f) => f.required || rows?.some((r) => r[f.key]));
  const downloadFailed = () =>
    downloadXlsx(
      `${templateName}-to-fix`,
      title,
      [...fields.map((f) => ({ label: f.label })), { label: t('Problem') }],
      failed.map((r) => [...fields.map((f) => r.row[f.key] ?? ''), r.message ?? '']),
    );

  return (
    <>
      <button onClick={() => (reset(), setOpen(true))}>
        <Icon name="upload" size={16} /> {t('Import')}
      </button>
      {open && (
        <div className="modal-backdrop" onMouseDown={() => !running && setOpen(false)}>
          <div
            className="modal wide"
            role="dialog"
            aria-modal="true"
            aria-label={title}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <h3>{title}</h3>
            {!rows && (
              <>
                <ol className="steps">
                  <li>
                    {t('Download the template, or use your own sheet with the same column names.')}{' '}
                    <button className="link" onClick={template}>
                      {t('Download template')}
                    </button>
                  </li>
                  <li>{t('Fill one row per record. Columns marked * are required.')}</li>
                  <li>
                    {t('Choose the file. You will see a preview before anything is created.')}
                  </li>
                </ol>
                <label className="dropzone">
                  <Icon name="upload" size={26} />
                  <b>{t('Choose an Excel file (.xlsx)')}</b>
                  <input
                    type="file"
                    accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    onChange={(e) => choose(e.target.files?.[0])}
                  />
                </label>
              </>
            )}
            {rows && !results && (
              <>
                <p>
                  {t('{n} rows found.', { n: rows.length })}{' '}
                  {rows.filter((r) => problem(r)).length > 0 &&
                    t('{n} have problems and will be skipped.', {
                      n: rows.filter((r) => problem(r)).length,
                    })}
                </p>
                {unknown.length > 0 && (
                  <p className="muted small">
                    {t('Ignored columns: {cols}', { cols: unknown.join(', ') })}
                  </p>
                )}
                <div className="dt-scroll preview">
                  <table className="dt">
                    <thead>
                      <tr>
                        <th>#</th>
                        {used.map((f) => (
                          <th key={f.key}>{f.label}</th>
                        ))}
                        <th>{t('Check')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.slice(0, 50).map((r, i) => {
                        const p = problem(r);
                        return (
                          <tr key={i} className={p ? 'bad' : ''}>
                            <td className="muted">{i + 2}</td>
                            {used.map((f) => (
                              <td key={f.key}>{r[f.key] ?? ''}</td>
                            ))}
                            <td className={p ? 'bad-text' : 'ok'}>{p ?? '✓'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {rows.length > 50 && (
                  <p className="muted small">{t('Showing the first 50 rows.')}</p>
                )}
                {running && (
                  <div className="progress" aria-label={t('Importing')}>
                    <span style={{ width: `${(progress / rows.length) * 100}%` }} />
                  </div>
                )}
                <div className="buttons end">
                  <button disabled={running} onClick={reset}>
                    {t('Choose another file')}
                  </button>
                  <button className="primary" disabled={running} onClick={run}>
                    {running
                      ? t('Importing {i} of {n}…', { i: progress, n: rows.length })
                      : t('Import {n} rows', { n: rows.filter((r) => !problem(r)).length })}
                  </button>
                </div>
              </>
            )}
            {results && (
              <>
                <p>
                  <b className="ok">{results.filter((r) => r.ok).length}</b> {t('imported')}
                  {failed.length > 0 && (
                    <>
                      {' · '}
                      <b className="bad-text">{failed.length}</b> {t('not imported')}
                    </>
                  )}
                </p>
                {failed.length > 0 && (
                  <ul className="problems">
                    {failed.slice(0, 20).map((r, i) => (
                      <li key={i}>
                        <b>{r.row[fields[0].key] ?? '—'}</b>: {r.message}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="buttons end">
                  {failed.length > 0 && (
                    <button onClick={downloadFailed}>
                      <Icon name="download" size={15} /> {t('Download rows to fix')}
                    </button>
                  )}
                  <button className="primary" onClick={() => setOpen(false)}>
                    {t('Close')}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
