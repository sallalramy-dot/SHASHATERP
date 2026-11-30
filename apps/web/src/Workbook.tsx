import {
  address,
  colName,
  evaluateSheet,
  formatValue,
  FUNCTION_NAMES,
  isError,
  literal,
  MAX_COLS,
  MAX_ROWS,
  shiftFormula,
  type CellValue,
} from '@shashat/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { parsePasted } from './excel';
import { ask, confirmAction, toast } from './feedback';
import { t } from './i18n';
import { Icon } from './icons';
import { Card, date, ErrorText, go, Link, post, useApi } from './ui';

/**
 * Workbooks: spreadsheets with formulas, attached to a record. A person types
 * numbers, text or formulas (=SUM(B2:B9), =B2*(1-C2), =VLOOKUP(...)) and the
 * sheet calculates as they type, with the same engine the server uses.
 */

export type WorkbookEntity = 'quotation' | 'opportunity' | 'project' | 'customer';

interface WorkbookData {
  cells: Record<string, string>;
  cols?: number;
  rows?: number;
  widths?: Record<string, number>;
  bold?: string[];
}
interface WorkbookRow {
  id: string;
  entity_type: WorkbookEntity;
  entity_id: string;
  title: string;
  version: number;
  updated_at: string;
  updated_by_name: string;
}
interface WorkbookFull extends WorkbookRow {
  data: WorkbookData;
  can_edit: boolean;
}

const ENTITY_PATH: Record<WorkbookEntity, string> = {
  quotation: 'quotations',
  opportunity: 'opportunities',
  project: 'projects',
  customer: 'customers',
};

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

/**
 * Costing sheet laid out like SHASHAT's quotation costing: unit cost in the
 * supplier's currency, the exchange rate looked up from a small table, then
 * supplier discount, shipping & duty and margin. Price = cost ÷ (1 − margin).
 */
async function costingTemplate(): Promise<WorkbookData> {
  const heads = [
    'Item',
    'Description',
    'Qty',
    'Unit cost',
    'Currency',
    'Rate to AED',
    'Supp. disc %',
    'Ship & duty %',
    'Margin %',
    'Unit cost AED',
    'Unit price AED',
    'Total AED',
  ];
  const cells: Record<string, string> = {};
  heads.forEach((h, i) => (cells[address(i, 0)] = h));
  // Exchange-rate table at N1:O6, from Finance › Exchange rates when available.
  let rates: { currency: string; rate: string }[] = [];
  try {
    rates = (await api<{ latest: { currency: string; rate: string }[] }>('/fx-rates')).latest;
  } catch {
    rates = [];
  }
  const table = [
    ['AED', '1'],
    ...['USD', 'EUR', 'GBP', 'CNY'].map((c) => [
      c,
      rates.find((r) => r.currency === c)?.rate ?? (c === 'USD' ? '3.6725' : ''),
    ]),
  ];
  cells.N1 = 'Currency';
  cells.O1 = 'Rate to AED';
  table.forEach(([c, r], i) => {
    cells[`N${i + 2}`] = c;
    if (r) cells[`O${i + 2}`] = r;
  });
  const last = 11;
  for (let r = 2; r <= last; r++) {
    cells[`F${r}`] = `=IF(E${r}="","",IFERROR(VLOOKUP(E${r},$N$2:$O$6,2),0))`;
    cells[`J${r}`] = `=IF(D${r}="","",D${r}*F${r}*(1-G${r})*(1+H${r}))`;
    cells[`K${r}`] = `=IF(J${r}="","",ROUND(J${r}/(1-I${r}),2))`;
    cells[`L${r}`] = `=IF(K${r}="","",K${r}*C${r})`;
  }
  Object.assign(cells, {
    A2: 'LED-P2.6',
    B2: 'Indoor LED cabinet 500×500',
    C2: '24',
    D2: '850',
    E2: 'USD',
    G2: '0%',
    H2: '20%',
    I2: '52%',
  });
  // Totals: selling price, cost (Σ qty × unit cost AED), profit and margin.
  for (let r = 2; r <= last; r++) cells[`M${r}`] = `=IF(J${r}="","",J${r}*C${r})`;
  Object.assign(cells, {
    M1: 'Line cost AED',
    A13: 'Total price',
    L13: `=SUM(L2:L${last})`,
    A14: 'Total cost',
    L14: `=SUM(M2:M${last})`,
    A15: 'Profit',
    L15: '=L13-L14',
    A16: 'Margin',
    L16: '=IFERROR(ROUND(L15/L13*100,1)&"%","")',
  });
  return {
    cells,
    cols: 15,
    rows: 30,
    widths: { A: 110, B: 220, M: 120, N: 90 },
    bold: [
      ...heads.map((_, i) => address(i, 0)),
      'M1',
      'N1',
      'O1',
      'A13',
      'L13',
      'A14',
      'A15',
      'A16',
    ],
  };
}

// ---------------------------------------------------------------------------
// Workbooks on a record
// ---------------------------------------------------------------------------

export function RecordWorkbooks({
  entityType,
  entityId,
  canCreate,
}: {
  entityType: WorkbookEntity;
  entityId: string;
  canCreate: boolean;
}) {
  const { data, error } = useApi<WorkbookRow[]>(
    `/workbooks?entityType=${entityType}&entityId=${entityId}`,
  );
  const create = async (kind: 'blank' | 'costing') => {
    const title = await ask(t('New workbook'), {
      label: t('Name'),
      required: true,
      initial: kind === 'costing' ? t('Costing workbook') : t('Workbook'),
      confirm: t('Create'),
    });
    if (!title) return;
    try {
      const w = await post<{ id: string }>('/workbooks', {
        entity_type: entityType,
        entity_id: entityId,
        title,
        data: kind === 'costing' ? await costingTemplate() : { cells: {} },
      });
      go(`/workbooks/${w.id}`);
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  // No access to workbooks on this record: show nothing rather than an error.
  if (error && /permission/i.test(error)) return null;
  return (
    <Card
      title={t('Workbooks')}
      actions={
        canCreate && (
          <>
            {(entityType === 'quotation' || entityType === 'opportunity') && (
              <button onClick={() => create('costing')}>
                <Icon name="grid" size={15} /> {t('Costing workbook')}
              </button>
            )}
            <button onClick={() => create('blank')}>
              <Icon name="plus" size={15} /> {t('Blank workbook')}
            </button>
          </>
        )
      }
    >
      <ErrorText error={error} />
      {data && data.length === 0 && (
        <p className="muted">
          {t('Spreadsheets with formulas kept with this record: costings, take-offs, BoQs.')}
        </p>
      )}
      {data && data.length > 0 && (
        <ul className="workbook-list">
          {data.map((w) => (
            <li key={w.id}>
              <Icon name="grid" size={16} />
              <Link to={`/workbooks/${w.id}`}>{w.title}</Link>
              <span className="muted small">
                {t('Saved {date} by {name}', { date: date(w.updated_at), name: w.updated_by_name })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// The workbook page
// ---------------------------------------------------------------------------

type Pos = { c: number; r: number };
const key = (p: Pos) => address(p.c, p.r);
const clampPos = (p: Pos, cols: number, rows: number): Pos => ({
  c: Math.max(0, Math.min(cols - 1, p.c)),
  r: Math.max(0, Math.min(rows - 1, p.r)),
});

export function WorkbookPage({ id }: { id: string }) {
  const { data: wb, error, reload } = useApi<WorkbookFull>(`/workbooks/${id}`);
  const [cells, setCells] = useState<Record<string, string>>({});
  const [bold, setBold] = useState<Set<string>>(new Set());
  const [size, setSize] = useState({ cols: 12, rows: 40 });
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [title, setTitle] = useState('');
  const [version, setVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sel, setSel] = useState<Pos>({ c: 0, r: 0 });
  const [anchor, setAnchor] = useState<Pos>({ c: 0, r: 0 });
  const [editing, setEditing] = useState<string | null>(null);
  const history = useRef<{ undo: Record<string, string>[]; redo: Record<string, string>[] }>({
    undo: [],
    redo: [],
  });
  const clip = useRef<{ text: string; origin: Pos } | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLInputElement>(null);
  const dragging = useRef(false);

  useEffect(() => {
    if (!wb) return;
    setCells(wb.data.cells ?? {});
    setBold(new Set(wb.data.bold ?? []));
    setWidths(wb.data.widths ?? {});
    setSize({
      cols: Math.max(wb.data.cols ?? 12, 1),
      rows: Math.max(wb.data.rows ?? 40, 1),
    });
    setTitle(wb.title);
    setVersion(wb.version);
    setDirty(false);
    history.current = { undo: [], redo: [] };
  }, [wb]);

  const values = useMemo(() => evaluateSheet(cells), [cells]);
  const canEdit = !!wb?.can_edit;
  const range = {
    c1: Math.min(sel.c, anchor.c),
    c2: Math.max(sel.c, anchor.c),
    r1: Math.min(sel.r, anchor.r),
    r2: Math.max(sel.r, anchor.r),
  };
  const inRange = (c: number, r: number) =>
    c >= range.c1 && c <= range.c2 && r >= range.r1 && r <= range.r2;

  /** Apply a change to the cells, keeping it for undo. */
  const change = useCallback(
    (fn: (prev: Record<string, string>) => Record<string, string>) => {
      if (!canEdit) return;
      setCells((prev) => {
        const next = fn(prev);
        if (next === prev) return prev;
        history.current.undo.push(prev);
        if (history.current.undo.length > 200) history.current.undo.shift();
        history.current.redo = [];
        return next;
      });
      setDirty(true);
    },
    [canEdit],
  );
  const setCell = (p: Pos, raw: string) =>
    change((prev) => {
      const k = key(p);
      if ((prev[k] ?? '') === raw) return prev;
      const next = { ...prev };
      if (raw === '') delete next[k];
      else next[k] = raw;
      return next;
    });

  const undo = () => {
    const prev = history.current.undo.pop();
    if (!prev) return;
    setCells((cur) => (history.current.redo.push(cur), prev));
    setDirty(true);
  };
  const redo = () => {
    const next = history.current.redo.pop();
    if (!next) return;
    setCells((cur) => (history.current.undo.push(cur), next));
    setDirty(true);
  };

  const select = (p: Pos, extend = false) => {
    const q = clampPos(p, size.cols, size.rows);
    setSel(q);
    if (!extend) setAnchor(q);
  };
  const focusGrid = () => setTimeout(() => grid.current?.focus({ preventScroll: true }), 0);
  const commit = (move?: Pos) => {
    if (editing === null) return;
    setCell(sel, editing.trim() === '' ? '' : editing);
    setEditing(null);
    if (move) select({ c: sel.c + move.c, r: sel.r + move.r });
    focusGrid();
  };
  const startEdit = (initial?: string) => {
    if (!canEdit) return;
    setEditing(initial ?? cells[key(sel)] ?? '');
    setTimeout(() => {
      const el = editor.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }, 0);
  };

  const save = async () => {
    if (!wb || !dirty || saving) return;
    setSaving(true);
    try {
      const r = await api<{ version: number }>(`/workbooks/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          version,
          title,
          data: { cells, cols: size.cols, rows: size.rows, widths, bold: [...bold] },
        }),
      });
      setVersion(r.version);
      setDirty(false);
      toast(t('Workbook saved'), 'ok');
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setSaving(false);
    }
  };

  // Ask before leaving with unsaved changes.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // Keep the selected cell in view.
  useEffect(() => {
    grid.current
      ?.querySelector(`[data-cell="${key(sel)}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  const fillDown = () =>
    change((prev) => {
      const next = { ...prev };
      const r1 = range.r1 === range.r2 ? range.r1 - 1 : range.r1;
      if (r1 < 0) return prev;
      for (let c = range.c1; c <= range.c2; c++) {
        const src = prev[address(c, r1)] ?? '';
        for (let r = r1 + 1; r <= range.r2; r++) {
          const v = shiftFormula(src, 0, r - r1);
          if (v) next[address(c, r)] = v;
          else delete next[address(c, r)];
        }
      }
      return next;
    });
  const fillRight = () =>
    change((prev) => {
      const next = { ...prev };
      const c1 = range.c1 === range.c2 ? range.c1 - 1 : range.c1;
      if (c1 < 0) return prev;
      for (let r = range.r1; r <= range.r2; r++) {
        const src = prev[address(c1, r)] ?? '';
        for (let c = c1 + 1; c <= range.c2; c++) {
          const v = shiftFormula(src, c - c1, 0);
          if (v) next[address(c, r)] = v;
          else delete next[address(c, r)];
        }
      }
      return next;
    });
  const clearRange = () =>
    change((prev) => {
      const next = { ...prev };
      let changed = false;
      for (let r = range.r1; r <= range.r2; r++)
        for (let c = range.c1; c <= range.c2; c++)
          if (address(c, r) in next) {
            delete next[address(c, r)];
            changed = true;
          }
      return changed ? next : prev;
    });
  const toggleBold = () => {
    if (!canEdit) return;
    const keys: string[] = [];
    for (let r = range.r1; r <= range.r2; r++)
      for (let c = range.c1; c <= range.c2; c++) keys.push(address(c, r));
    setBold((prev) => {
      const next = new Set(prev);
      const on = !keys.every((k) => prev.has(k));
      keys.forEach((k) => (on ? next.add(k) : next.delete(k)));
      return next;
    });
    setDirty(true);
  };
  const grow = (dCols: number, dRows: number) => {
    setSize((s) => ({
      cols: Math.min(MAX_COLS, s.cols + dCols),
      rows: Math.min(MAX_ROWS, s.rows + dRows),
    }));
    setDirty(true);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey;
    if (editing !== null) {
      // Keys typed before the cell editor has focus still go into the cell.
      if (e.target === grid.current && !mod && !e.altKey) {
        if (e.key.length === 1) {
          e.preventDefault();
          setEditing((v) => (v ?? '') + e.key);
        } else if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          commit(e.key === 'Tab' ? { c: e.shiftKey ? -1 : 1, r: 0 } : { c: 0, r: 1 });
        } else if (e.key === 'Backspace') {
          e.preventDefault();
          setEditing((v) => (v ?? '').slice(0, -1));
        }
      }
      return;
    }
    const rtl = document.documentElement.dir === 'rtl';
    const moves: Record<string, Pos> = {
      ArrowUp: { c: 0, r: -1 },
      ArrowDown: { c: 0, r: 1 },
      ArrowLeft: { c: rtl ? 1 : -1, r: 0 },
      ArrowRight: { c: rtl ? -1 : 1, r: 0 },
    };
    if (moves[e.key]) {
      e.preventDefault();
      const m = moves[e.key];
      const jump = mod ? 1000 : 1;
      select({ c: sel.c + m.c * jump, r: sel.r + m.r * jump }, e.shiftKey);
    } else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault();
      if (e.key === 'Enter' && e.shiftKey) select({ c: sel.c, r: sel.r - 1 });
      else startEdit();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      select({ c: sel.c + (e.shiftKey ? -1 : 1), r: sel.r });
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      clearRange();
    } else if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
    } else if (mod && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      fillDown();
    } else if (mod && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      fillRight();
    } else if (mod && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      toggleBold();
    } else if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    } else if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setAnchor({ c: 0, r: 0 });
      setSel({ c: size.cols - 1, r: size.rows - 1 });
    } else if (!mod && !e.altKey && e.key.length === 1) {
      e.preventDefault();
      startEdit(e.key);
    }
  };

  const onCopy = (e: React.ClipboardEvent) => {
    if (editing !== null) return;
    e.preventDefault();
    const lines: string[] = [];
    for (let r = range.r1; r <= range.r2; r++) {
      const row: string[] = [];
      for (let c = range.c1; c <= range.c2; c++) row.push(cells[address(c, r)] ?? '');
      lines.push(row.join('\t'));
    }
    const text = lines.join('\n');
    e.clipboardData.setData('text/plain', text);
    clip.current = { text, origin: { c: range.c1, r: range.r1 } };
  };
  const onCut = (e: React.ClipboardEvent) => {
    onCopy(e);
    clearRange();
  };
  const onPaste = (e: React.ClipboardEvent) => {
    if (editing !== null || !canEdit) return;
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    // Copied inside a workbook: formulas move with the cells, as in Excel.
    const internal = clip.current?.text === text ? clip.current.origin : null;
    const block = text.includes('\t') || text.includes('\n') ? parsePasted(text) : [[text]];
    const needRows = range.r1 + block.length;
    const needCols = range.c1 + Math.max(...block.map((b) => b.length));
    if (needRows > size.rows || needCols > size.cols)
      setSize((s) => ({
        cols: Math.min(MAX_COLS, Math.max(s.cols, needCols)),
        rows: Math.min(MAX_ROWS, Math.max(s.rows, needRows)),
      }));
    change((prev) => {
      const next = { ...prev };
      block.forEach((row, i) =>
        row.forEach((v, j) => {
          const c = range.c1 + j;
          const r = range.r1 + i;
          if (c >= MAX_COLS || r >= MAX_ROWS) return;
          const raw = internal ? shiftFormula(v, range.c1 - internal.c, range.r1 - internal.r) : v;
          const k = address(c, r);
          if (raw === '') delete next[k];
          else next[k] = raw;
        }),
      );
      return next;
    });
    setAnchor({ c: range.c1, r: range.r1 });
    setSel({
      c: Math.min(MAX_COLS - 1, range.c1 + Math.max(...block.map((b) => b.length)) - 1),
      r: Math.min(MAX_ROWS - 1, range.r1 + block.length - 1),
    });
  };

  /** Clicking a cell while typing a formula inserts its reference. */
  const wantsRef = editing !== null && editing.startsWith('=') && /[=(,+\-*/^&<>:]$/.test(editing);
  const onCellDown = (p: Pos, e: React.MouseEvent) => {
    if (wantsRef) {
      e.preventDefault();
      setEditing((v) => (v ?? '') + key(p));
      setTimeout(() => editor.current?.focus(), 0);
      return;
    }
    if (editing !== null) commit();
    dragging.current = true;
    select(p, e.shiftKey);
    focusGrid();
  };

  const exportXlsx = async () => {
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    book.creator = 'SHASHAT ERP';
    const sheet = book.addWorksheet(title.slice(0, 31) || 'Sheet1');
    for (const [k, raw] of Object.entries(cells)) {
      const cell = sheet.getCell(k);
      const v = values[k];
      if (raw.startsWith('=') && raw.length > 1)
        cell.value = {
          formula: raw.slice(1),
          result: isError(v) ? undefined : (v as number | string | boolean),
        } as never;
      else cell.value = literal(raw);
      if (bold.has(k)) cell.font = { bold: true };
      if (typeof v === 'number' && !Number.isInteger(v)) cell.numFmt = '#,##0.00';
    }
    for (let c = 0; c < size.cols; c++)
      sheet.getColumn(c + 1).width = Math.round((widths[colName(c)] ?? 110) / 7);
    const buffer = await book.xlsx.writeBuffer();
    const url = URL.createObjectURL(
      new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title || 'workbook'}.xlsx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  const importXlsx = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) return toast(t('The file is larger than 10 MB.'), 'bad');
    if (
      Object.keys(cells).length &&
      !(await confirmAction(t('Replace this workbook with the file?'), {
        body: t('The cells here are replaced by the first sheet of the file. You can undo.'),
        confirm: t('Replace'),
      }))
    )
      return;
    try {
      const { default: ExcelJS } = await import('exceljs');
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(await file.arrayBuffer());
      const sheet = book.worksheets[0];
      if (!sheet) throw new Error(t('The file has no sheets.'));
      const next: Record<string, string> = {};
      const nextBold = new Set<string>();
      let maxC = 0;
      let maxR = 0;
      sheet.eachRow({ includeEmpty: false }, (row, r) =>
        row.eachCell({ includeEmpty: false }, (cell, c) => {
          if (c > MAX_COLS || r > MAX_ROWS) return;
          const k = address(c - 1, r - 1);
          const v = cell.value as unknown;
          let raw = '';
          if (v && typeof v === 'object' && 'formula' in v)
            raw = `=${(v as { formula: string }).formula}`;
          else if (v && typeof v === 'object' && 'richText' in v)
            raw = (v as { richText: { text: string }[] }).richText.map((x) => x.text).join('');
          else if (v instanceof Date) raw = v.toISOString().slice(0, 10);
          else if (v && typeof v === 'object' && 'result' in v)
            raw = String((v as { result: unknown }).result ?? '');
          else if (v !== null && v !== undefined) raw = String(v);
          if (!raw) return;
          next[k] = raw;
          if (cell.font?.bold) nextBold.add(k);
          maxC = Math.max(maxC, c);
          maxR = Math.max(maxR, r);
        }),
      );
      change(() => next);
      setBold(nextBold);
      setSize((s) => ({ cols: Math.max(s.cols, maxC), rows: Math.max(s.rows, maxR + 5) }));
      toast(t('{n} cells imported', { n: Object.keys(next).length }), 'ok');
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const remove = async () => {
    if (
      !(await confirmAction(t('Delete this workbook?'), {
        body: t('It is removed from the record. The audit trail keeps a note that it existed.'),
        confirm: t('Delete'),
        danger: true,
      }))
    )
      return;
    try {
      await api(`/workbooks/${id}`, { method: 'DELETE' });
      if (wb) go(`/${ENTITY_PATH[wb.entity_type]}/${wb.entity_id}`);
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  if (!wb) return <ErrorText error={error} />;

  // Status bar figures for the selection, like Excel's.
  const picked: number[] = [];
  let filled = 0;
  for (let r = range.r1; r <= range.r2; r++)
    for (let c = range.c1; c <= range.c2; c++) {
      const v = values[address(c, r)];
      if (v !== undefined && v !== '') filled++;
      if (typeof v === 'number') picked.push(v);
    }
  const sum = picked.reduce((s, x) => s + x, 0);
  const multi = range.c1 !== range.c2 || range.r1 !== range.r2;
  const raw = cells[key(sel)] ?? '';

  return (
    <div className="page workbook-page">
      <div className="page-head">
        <div>
          <div className="muted small">
            <Link to={`/${ENTITY_PATH[wb.entity_type]}/${wb.entity_id}`}>
              ← {t('Back to the record')}
            </Link>
          </div>
          <input
            className="workbook-title"
            value={title}
            disabled={!canEdit}
            aria-label={t('Workbook name')}
            onChange={(e) => (setTitle(e.target.value), setDirty(true))}
          />
          <div className="muted small">
            {dirty
              ? t('Unsaved changes')
              : t('Saved {date} by {name}', {
                  date: date(wb.updated_at),
                  name: wb.updated_by_name,
                })}
          </div>
        </div>
        <span className="grow" />
        <div className="buttons">
          <button onClick={exportXlsx}>
            <Icon name="download" size={16} /> {t('Excel')}
          </button>
          {canEdit && (
            <>
              <label className="button upload">
                <Icon name="upload" size={16} /> {t('Open Excel file')}
                <input
                  type="file"
                  hidden
                  accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  onChange={(e) => (importXlsx(e.target.files?.[0]), (e.target.value = ''))}
                />
              </label>
              <button className="danger" onClick={remove}>
                {t('Delete')}
              </button>
              <button className="primary" disabled={!dirty || saving} onClick={save}>
                {saving ? t('Saving…') : t('Save')}
              </button>
            </>
          )}
        </div>
      </div>

      {canEdit && (
        <div className="wb-toolbar" role="toolbar" aria-label={t('Workbook tools')}>
          <button className="icon" title={t('Undo (Ctrl+Z)')} onClick={undo}>
            ↶
          </button>
          <button className="icon" title={t('Redo (Ctrl+Y)')} onClick={redo}>
            ↷
          </button>
          <button className="icon" title={t('Bold (Ctrl+B)')} onClick={toggleBold}>
            <b>B</b>
          </button>
          <button title={t('Fill down (Ctrl+D)')} onClick={fillDown}>
            {t('Fill down')}
          </button>
          <button title={t('Fill right (Ctrl+R)')} onClick={fillRight}>
            {t('Fill right')}
          </button>
          <button onClick={() => grow(0, 20)}>+ {t('20 rows')}</button>
          <button onClick={() => grow(1, 0)} disabled={size.cols >= MAX_COLS}>
            + {t('Column')}
          </button>
          <span className="grow" />
          <details className="wb-help">
            <summary>{t('Functions')}</summary>
            <p className="small">
              {FUNCTION_NAMES.join(', ')}.{' '}
              {t(
                'Use $ to keep a reference fixed when filling ($B$1). Percentages like 20% are read as 0.2.',
              )}
            </p>
          </details>
        </div>
      )}

      <div className="wb-formula">
        <span className="wb-addr">
          {multi
            ? `${key({ c: range.c1, r: range.r1 })}:${key({ c: range.c2, r: range.r2 })}`
            : key(sel)}
        </span>
        <span className="wb-fx">fx</span>
        <input
          value={editing ?? raw}
          disabled={!canEdit}
          aria-label={t('Cell contents')}
          onFocus={() => editing === null && setEditing(raw)}
          onChange={(e) => setEditing(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit({ c: 0, r: 1 });
            if (e.key === 'Escape') {
              setEditing(null);
              focusGrid();
            }
          }}
        />
      </div>

      <div
        className="wb-grid"
        ref={grid}
        tabIndex={0}
        role="grid"
        aria-label={title}
        onKeyDown={onKeyDown}
        onCopy={onCopy}
        onCut={onCut}
        onPaste={onPaste}
        onMouseUp={() => (dragging.current = false)}
        onMouseLeave={() => (dragging.current = false)}
      >
        <table>
          <colgroup>
            <col style={{ width: 44 }} />
            {Array.from({ length: size.cols }, (_, c) => (
              <col key={c} style={{ width: widths[colName(c)] ?? 110 }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th className="corner" />
              {Array.from({ length: size.cols }, (_, c) => (
                <th
                  key={c}
                  className={c >= range.c1 && c <= range.c2 ? 'on' : ''}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setAnchor({ c, r: 0 });
                    setSel({ c, r: size.rows - 1 });
                    focusGrid();
                  }}
                >
                  {colName(c)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: size.rows }, (_, r) => (
              <tr key={r}>
                <th
                  className={r >= range.r1 && r <= range.r2 ? 'on' : ''}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setAnchor({ c: 0, r });
                    setSel({ c: size.cols - 1, r });
                    focusGrid();
                  }}
                >
                  {r + 1}
                </th>
                {Array.from({ length: size.cols }, (_, c) => {
                  const k = address(c, r);
                  const v: CellValue | undefined = values[k];
                  const active = sel.c === c && sel.r === r;
                  const cls = [
                    typeof v === 'number' ? 'num' : '',
                    isError(v) ? 'err' : '',
                    bold.has(k) ? 'b' : '',
                    inRange(c, r) && multi ? 'in' : '',
                    active ? 'active' : '',
                    cells[k]?.startsWith('=') ? 'f' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <td
                      key={c}
                      data-cell={k}
                      className={cls}
                      aria-selected={active}
                      onMouseDown={(e) => onCellDown({ c, r }, e)}
                      onMouseEnter={() => dragging.current && select({ c, r }, true)}
                      onDoubleClick={() => startEdit()}
                      title={isError(v) ? errorHelp(v.code) : undefined}
                    >
                      {active && editing !== null ? (
                        <input
                          ref={editor}
                          autoFocus
                          className="wb-edit"
                          value={editing}
                          onChange={(e) => setEditing(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commit({ c: 0, r: e.shiftKey ? -1 : 1 });
                            } else if (e.key === 'Tab') {
                              e.preventDefault();
                              commit({ c: e.shiftKey ? -1 : 1, r: 0 });
                            } else if (e.key === 'Escape') {
                              setEditing(null);
                              focusGrid();
                            }
                            e.stopPropagation();
                          }}
                          onBlur={(e) => {
                            // Leaving for the formula bar keeps editing.
                            if ((e.relatedTarget as HTMLElement | null)?.closest('.wb-formula'))
                              return;
                            if (!wantsRef) commit();
                          }}
                        />
                      ) : v === undefined ? (
                        ''
                      ) : cells[k]?.trim().endsWith('%') && !cells[k].startsWith('=') ? (
                        cells[k].trim()
                      ) : (
                        formatValue(v)
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="wb-status">
        <span>
          {canEdit
            ? t('Type to fill a cell, = to start a formula. Ctrl+C / Ctrl+V work with Excel.')
            : t('You can view this workbook but not change it.')}
        </span>
        <span className="grow" />
        {multi && picked.length > 0 && (
          <>
            <span>
              {t('Sum')}: <b>{formatValue(sum)}</b>
            </span>
            <span>
              {t('Average')}: <b>{formatValue(sum / picked.length)}</b>
            </span>
          </>
        )}
        {multi && (
          <span>
            {t('Count')}: <b>{filled}</b>
          </span>
        )}
        <button className="link" onClick={reload}>
          {t('Reload')}
        </button>
      </div>
    </div>
  );
}

function errorHelp(code: string) {
  switch (code) {
    case '#DIV/0!':
      return t('Division by zero');
    case '#NAME?':
      return t('Unknown function or name');
    case '#REF!':
      return t('The reference is outside the sheet');
    case '#VALUE!':
      return t('A value is text where a number is needed');
    case '#N/A':
      return t('Not found in the lookup table');
    case '#CYCLE!':
      return t('The formula refers to itself');
    default:
      return t('The formula could not be read');
  }
}
