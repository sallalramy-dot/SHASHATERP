import { Workbook, type WorkbookInstance } from '@fortune-sheet/react';
import '@fortune-sheet/react/dist/index.css';
import { locale, type Cell, type Op, type Sheet } from '@fortune-sheet/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { authHeaders } from './api';
import {
  GraphWorkbook,
  rangeOrigin,
  signedInAccount,
  signIn,
  signOut,
  type MicrosoftApp,
} from './excel/graphEdit';
import { xlsxToSheets } from './excel/xlsxToSheets';
import { useOneDriveChanges } from './OneDrive';
import { ErrorText, date, useApi } from './ui';

/**
 * A real spreadsheet inside the ERP: the workbook from OneDrive with every
 * tab, its formatting and formulas. Read-only until the person signs in with
 * Microsoft; then each edit goes straight into the OneDrive file through
 * Excel (so Excel recalculates it, people in Excel online see it at once,
 * and the ERP's sync turns the saved costing into a new revision).
 */

// New text uses Excel's default font (Calibri), not the spreadsheet's Times New Roman.
try {
  (locale({ lang: 'en' } as never) as { fontarray: string[] }).fontarray[0] = 'Calibri';
} catch {
  // An older or newer sheet component: keep its default font.
}

interface Item {
  path: string;
  name: string;
  drive_id: string;
  item_id: string;
  web_url: string | null;
  modified_at: string | null;
  microsoft: MicrosoftApp | null;
  /** The ERP's costing copy of a quote: read-only, the quote is the master (QUO-1). */
  erp_copy: { quotation_id: string; number: string } | null;
}

type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving'; count: number }
  | { kind: 'saved'; at: Date }
  | { kind: 'error'; message: string };

// Formatting the sheet can save into Excel; the rest of the toolbar is left out.
const TOOLBAR = [
  'undo',
  'redo',
  '|',
  'bold',
  'italic',
  'strike-through',
  'underline',
  '|',
  'font-size',
  'font-color',
  'background',
  '|',
  'horizontal-align',
  'vertical-align',
  'text-wrap',
  '|',
  'search',
];
const CELL_MENU = [
  'copy',
  'paste',
  '|',
  'insert-row',
  'insert-column',
  'delete-row',
  'delete-column',
];
const HEADER_MENU = [
  'copy',
  'paste',
  '|',
  'insert-row',
  'insert-column',
  'delete-row',
  'delete-column',
];
const VALUE_KEYS = new Set(['v', 'm', 'f', 'ct']);
const STYLE_KEYS = new Set(['bl', 'it', 'un', 'cl', 'fc', 'fs', 'ff', 'bg', 'ht', 'vt', 'tb']);
const H = ['Center', 'Left', 'Right'];
const V = ['Center', 'Top', 'Bottom'];

interface Dirty {
  sheetId: string;
  r: number;
  c: number;
  value: boolean;
  styles: Set<string>;
}

export function SheetPage() {
  const path = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('path') ?? '';
  const { data: item, error } = useApi<Item>(
    path ? `/onedrive/item?path=${encodeURIComponent(path)}` : null,
  );
  const [loaded, setLoaded] = useState<{
    sheets: Sheet[];
    names: Record<string, string>;
    key: number;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const wb = useRef<WorkbookInstance>(null);
  const excel = useRef<GraphWorkbook | null>(null);
  const dirty = useRef(new Map<string, Dirty>());
  const structure = useRef<Op[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const busy = useRef(false);
  const applying = useRef(false);
  // Cells just updated from Excel: the sheet reports them back as edits a moment later.
  const echo = useRef(new Map<string, number>());

  /** Download the workbook (through the ERP) and show it. */
  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch(`/api/v1/migration/project-file?path=${encodeURIComponent(path)}`, {
        headers: await authHeaders(),
      });
      if (!res.ok)
        throw new Error(
          ((await res.json().catch(() => ({}))) as { message?: string }).message ??
            `Could not open the file (${res.status})`,
        );
      const converted = await xlsxToSheets(await res.arrayBuffer());
      setLoaded((prev) => ({ ...converted, key: (prev?.key ?? 0) + 1 }));
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [path]);

  useEffect(() => {
    if (path) void load();
  }, [load, path]);

  // Already signed in with Microsoft (from an earlier visit)?
  useEffect(() => {
    if (!item?.microsoft) return;
    void signedInAccount(item.microsoft).then((a) => setAccount(a?.username ?? null));
  }, [item?.microsoft]);

  useEffect(() => {
    if (!item?.microsoft || !account) return;
    excel.current = new GraphWorkbook(item.microsoft, item.drive_id, item.item_id);
    return () => {
      void excel.current?.close();
      excel.current = null;
    };
  }, [item, account]);

  const sheetName = (id: string) => {
    const s = wb.current?.getAllSheets().find((x) => x.id === id);
    return loaded?.names[id] ?? s?.name ?? '';
  };

  /** Bring the sheet up to date with Excel: its values, formulas and the text Excel shows. */
  const refreshFromExcel = useCallback(
    async (sheetIds?: string[]) => {
      const x = excel.current;
      const api = wb.current;
      if (!x || !api || !loaded) return;
      const ids = sheetIds ?? Object.keys(loaded.names);
      for (const id of ids) {
        const rng = await x.usedRange(loaded.names[id] ?? '');
        const { r: r0, c: c0 } = rangeOrigin(rng.address);
        const data = api.getAllSheets().find((s) => s.id === id)?.data ?? [];
        applying.current = true;
        try {
          rng.formulas.forEach((row, i) =>
            row.forEach((f, j) => {
              const r = r0 + i;
              const c = c0 + j;
              if (dirty.current.has(`${id}:${r}:${c}`)) return; // our own edit still on its way
              const v = rng.values[i]![j] as string | number | boolean;
              const text = rng.text[i]![j] ?? '';
              const cur = (data[r]?.[c] ?? null) as Cell | null;
              const formula = typeof f === 'string' && f.startsWith('=') ? f : undefined;
              const same =
                (cur?.f ?? undefined) === formula &&
                (cur?.v ?? '') === (v ?? '') &&
                String(cur?.m ?? '') === text;
              if (same) return;
              if (!formula && (v === '' || v === null) && !cur?.v && !cur?.f) return;
              echo.current.set(`${id}:${r}:${c}`, Date.now() + 3000);
              api.setCellValue(
                r,
                c,
                formula ? { f: formula, v, m: text } : v === '' ? { v: '', m: '' } : { v, m: text },
                { id },
              );
            }),
          );
        } finally {
          applying.current = false;
        }
      }
    },
    [loaded],
  );

  /** Send the queued edits to Excel, one cell at a time, then take Excel's results back. */
  const flush = useCallback(async () => {
    const x = excel.current;
    const api = wb.current;
    if (!x || !api || busy.current) return;
    busy.current = true;
    try {
      const touched = new Set<string>();
      // Rows and columns inserted or deleted: Excel shifts the cells (and formulas) itself.
      const ops = structure.current.splice(0);
      for (const op of ops) {
        const v = op.value as {
          type: 'row' | 'column';
          index?: number;
          count?: number;
          direction?: string;
          start?: number;
          end?: number;
          id?: string;
        };
        const name = sheetName(op.id!);
        setSave({ kind: 'saving', count: 1 });
        if (op.op === 'insertRowCol')
          await x.insert(
            name,
            v.type,
            v.direction === 'lefttop' ? v.index! : v.index! + 1,
            v.count ?? 1,
          );
        else await x.remove(name, v.type, v.start!, v.end!);
        touched.add(op.id!);
      }
      while (dirty.current.size) {
        const [key, d] = dirty.current.entries().next().value as [string, Dirty];
        setSave({ kind: 'saving', count: dirty.current.size });
        const sheet = api.getAllSheets().find((s) => s.id === d.sheetId);
        const cell = (sheet?.data?.[d.r]?.[d.c] ?? null) as Cell | null;
        const name = sheetName(d.sheetId);
        if (d.value) {
          const content =
            cell?.f ??
            (cell?.v === undefined || cell?.v === null
              ? null
              : cell.ct?.t === 'n' &&
                  typeof cell.v === 'string' &&
                  cell.v.trim() !== '' &&
                  !Number.isNaN(Number(cell.v))
                ? Number(cell.v)
                : cell.v);
          await x.setCell(name, d.r, d.c, content as string | number | boolean | null);
        }
        if (d.styles.size) {
          const s = d.styles;
          await x.setFormat(name, d.r, d.c, {
            bold: s.has('bl') ? !!cell?.bl : undefined,
            italic: s.has('it') ? !!cell?.it : undefined,
            underline: s.has('un') ? !!cell?.un : undefined,
            strike: s.has('cl') ? !!cell?.cl : undefined,
            color: s.has('fc') ? (cell?.fc ?? '#000000') : undefined,
            size: s.has('fs') && cell?.fs ? Number(cell.fs) : undefined,
            name: s.has('ff') && typeof cell?.ff === 'string' ? cell.ff : undefined,
            fill: s.has('bg') ? (cell?.bg ?? null) : undefined,
            horizontal: s.has('ht') ? (H[Number(cell?.ht ?? -1)] ?? 'General') : undefined,
            vertical: s.has('vt') ? (V[Number(cell?.vt ?? 2)] ?? 'Bottom') : undefined,
            wrap: s.has('tb') ? cell?.tb === '2' : undefined,
          });
        }
        // Only now: a newer edit of the same cell made meanwhile stays queued.
        if (dirty.current.get(key) === d) dirty.current.delete(key);
        touched.add(d.sheetId);
      }
      await refreshFromExcel([...touched]);
      setSave({ kind: 'saved', at: new Date() });
    } catch (e) {
      setSave({ kind: 'error', message: (e as Error).message });
    } finally {
      busy.current = false;
      if (dirty.current.size || structure.current.length)
        timer.current = setTimeout(() => void flush(), 500);
    }
  }, [refreshFromExcel, loaded]);

  const onOp = useCallback(
    (ops: Op[]) => {
      if (applying.current || !account) return;
      const structural = ops.filter((o) => o.op === 'insertRowCol' || o.op === 'deleteRowCol');
      if (structural.length) {
        structure.current.push(...structural);
      } else {
        for (const op of ops) {
          if (op.path[0] !== 'data' || typeof op.path[1] !== 'number' || !op.id) continue;
          const r = op.path[1];
          const mark = (c: number, attr?: string) => {
            const key = `${op.id}:${r}:${c}`;
            if ((echo.current.get(key) ?? 0) > Date.now()) return; // Excel's own value coming back
            const d = dirty.current.get(key) ?? {
              sheetId: op.id!,
              r,
              c,
              value: false,
              styles: new Set<string>(),
            };
            if (!attr || VALUE_KEYS.has(attr)) d.value = true;
            else if (STYLE_KEYS.has(attr)) d.styles.add(attr);
            else return;
            // A new object, so a flush in progress does not drop this later change.
            dirty.current.set(key, { ...d, styles: new Set(d.styles) });
          };
          if (typeof op.path[2] === 'number') mark(op.path[2], op.path[3] as string | undefined);
          else if (Array.isArray(op.value))
            (op.value as (Cell | null)[]).forEach((cell, c) => cell && mark(c));
        }
      }
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), 350);
    },
    [account, flush],
  );

  // Someone saved the file elsewhere (Excel online, another ERP user): show their change.
  useOneDriveChanges((e) => {
    if (e.kind !== 'file' || e.path !== path) return;
    if (excel.current) void refreshFromExcel().catch(() => undefined);
    else void load();
  });

  const settings = useMemo(
    () => ({
      toolbarItems: TOOLBAR,
      cellContextMenu: CELL_MENU,
      headerContextMenu: HEADER_MENU,
      sheetTabContextMenu: [] as string[],
    }),
    [],
  );

  if (!path) return <p>No file chosen.</p>;
  if (error) return <ErrorText error={error} />;
  const canEdit = !!item?.microsoft && !!account && !item.erp_copy;
  return (
    <section className="sheet-page">
      <div className="toolbar">
        <h2 className="grow" title={path}>
          {item?.name ?? path.split('/').pop()}
        </h2>
        <SaveBadge state={save} canEdit={canEdit} />
        {item?.microsoft &&
          !item.erp_copy &&
          (account ? (
            <button
              className="ghost"
              title={`Signed in as ${account}`}
              onClick={() => void signOut(item.microsoft!).then(() => setAccount(null))}
            >
              Sign out of Microsoft
            </button>
          ) : (
            <button
              className="primary"
              onClick={() =>
                void signIn(item.microsoft!).then(
                  (a) => {
                    setAccount(a.username);
                    setLoaded((l) => (l ? { ...l, key: l.key + 1 } : l)); // re-open editable
                  },
                  (e: Error) => setSave({ kind: 'error', message: e.message }),
                )
              }
            >
              Sign in with Microsoft to edit
            </button>
          ))}
        {item?.web_url && (
          <a className="link" href={item.web_url} target="_blank" rel="noopener noreferrer">
            Excel online
          </a>
        )}
        <button onClick={() => history.back()}>Back</button>
      </div>
      <p className="muted small">
        {item?.path.split('/').slice(0, -1).join(' / ')}
        {item?.modified_at && ` · saved in OneDrive ${date(item.modified_at)}`}
        {!item?.microsoft &&
          !item?.erp_copy &&
          ' · Read-only: Microsoft 365 is not connected for editing.'}
      </p>
      {item?.erp_copy && (
        <p className="warning">
          The ERP writes this costing copy from quotation{' '}
          <a href={`#/quotations/${item.erp_copy.quotation_id}`}>{item.erp_copy.number}</a> on every
          save, so it is read-only here. Change the quote in the ERP. If the ERP cannot be used,
          unprotect the sheet in Excel and work there; the quote shows the saved sheet for someone
          to compare and import.
        </p>
      )}
      <ErrorText error={loadError} />
      {!loaded && !loadError && <p className="muted">Opening the workbook…</p>}
      {loaded && (
        <div className="sheet-frame">
          <Workbook
            key={`${loaded.key}-${canEdit}`}
            ref={wb}
            data={loaded.sheets}
            allowEdit={canEdit}
            defaultFontSize={11}
            showToolbar={canEdit}
            onOp={onOp}
            {...settings}
          />
        </div>
      )}
    </section>
  );
}

function SaveBadge({ state, canEdit }: { state: SaveState; canEdit: boolean }) {
  if (!canEdit && state.kind !== 'error') return <span className="tag">Read-only</span>;
  switch (state.kind) {
    case 'saving':
      return <span className="tag">Saving to OneDrive… {state.count > 1 ? state.count : ''}</span>;
    case 'saved':
      return (
        <span className="tag" title={state.at.toLocaleTimeString()}>
          ✓ Saved to OneDrive
        </span>
      );
    case 'error':
      return <span className="error small">{state.message}</span>;
    default:
      return <span className="tag">Edits save to OneDrive</span>;
  }
}
