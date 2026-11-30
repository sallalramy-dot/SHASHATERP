import { useEffect, type RefObject } from 'react';
import { api } from './api';
import { parsePasted } from './excel';
import { t } from './i18n';

/**
 * Spreadsheet keys for any table of inputs ("sheet mode"):
 * - Enter / Arrow down and Arrow up move to the same column in the next or
 *   previous row; Arrow left and right move cells when the caret is at the edge.
 * - Ctrl+D fills the cell from the one above (like Excel's fill down); with
 *   several rows selected by Shift+click it is not needed: paste does it.
 * - Pasting a block copied from Excel fills cells right and down from the
 *   current cell. Rows beyond the table go to `onExtraRows`.
 * Values are set through the inputs, so each screen's own validation and
 * save path apply.
 */

type Cell = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
const CELL =
  'input:not([type=checkbox]):not([type=radio]):not([disabled]), textarea:not([disabled]), select:not([disabled])';

function position(el: Element) {
  const td = el.closest('td');
  const tr = td?.closest('tr');
  const body = tr?.parentElement;
  if (!td || !tr || !body) return null;
  return {
    rows: Array.from(body.children) as HTMLTableRowElement[],
    row: Array.prototype.indexOf.call(body.children, tr) as number,
    col: Array.prototype.indexOf.call(tr.children, td) as number,
  };
}

function cellAt(rows: HTMLTableRowElement[], row: number, col: number): Cell | null {
  const td = rows[row]?.children[col];
  return (td?.querySelector(CELL) as Cell | null) ?? null;
}

/** Set a React-controlled input's value so its onChange runs. */
export function setCellValue(el: Cell, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(
    new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
  );
}

function move(rows: HTMLTableRowElement[], row: number, col: number, dRow: number, dCol: number) {
  const focus = (t: Cell) => {
    t.focus();
    if (t instanceof HTMLInputElement) t.select();
    return true;
  };
  if (dRow) {
    for (let r = row + dRow; r >= 0 && r < rows.length; r += dRow) {
      const t = cellAt(rows, r, col);
      if (t) return focus(t);
    }
    return false;
  }
  const width = rows[row].children.length;
  for (let c = col + dCol; c >= 0 && c < width; c += dCol) {
    const t = cellAt(rows, row, c);
    if (t) return focus(t);
  }
  return false;
}

export function useSheetKeys(
  ref: RefObject<HTMLElement | null>,
  opts: {
    enabled?: boolean;
    /** Pasted rows that did not fit; `cell` is where the paste started. */
    onExtraRows?: (rows: string[][], startCol: number, cell: Element) => void;
  } = {},
) {
  const { enabled = true, onExtraRows } = opts;
  useEffect(() => {
    const root = ref.current;
    if (!root || !enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as Cell;
      if (!el.matches?.(CELL)) return;
      const p = position(el);
      if (!p) return;
      const isText = el instanceof HTMLTextAreaElement;
      const atStart =
        !(el instanceof HTMLSelectElement) &&
        (el.selectionStart ?? 0) === 0 &&
        (el.selectionEnd ?? 0) === 0;
      const atEnd =
        !(el instanceof HTMLSelectElement) && (el.selectionEnd ?? 0) === String(el.value).length;
      if (
        (e.key === 'Enter' && !e.shiftKey && !isText) ||
        (e.key === 'ArrowDown' && !isText && !(el instanceof HTMLSelectElement))
      ) {
        if (move(p.rows, p.row, p.col, 1, 0)) e.preventDefault();
      } else if (e.key === 'ArrowUp' && !isText && !(el instanceof HTMLSelectElement)) {
        if (move(p.rows, p.row, p.col, -1, 0)) e.preventDefault();
      } else if (e.key === 'ArrowRight' && atEnd && !isText) {
        const rtl = document.documentElement.dir === 'rtl';
        if (move(p.rows, p.row, p.col, 0, rtl ? -1 : 1)) e.preventDefault();
      } else if (e.key === 'ArrowLeft' && atStart && !isText) {
        const rtl = document.documentElement.dir === 'rtl';
        if (move(p.rows, p.row, p.col, 0, rtl ? 1 : -1)) e.preventDefault();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
        const above = cellAt(p.rows, p.row - 1, p.col);
        if (above) {
          e.preventDefault();
          setCellValue(el, above.value);
        }
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      const el = e.target as Cell;
      if (!el.matches?.(CELL)) return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!/[\t\n]/.test(text.replace(/\n$/, ''))) return; // a single value pastes normally
      const p = position(el);
      if (!p) return;
      e.preventDefault();
      const grid = parsePasted(text);
      const extra: string[][] = [];
      grid.forEach((values, i) => {
        const r = p.row + i;
        if (r >= p.rows.length) return extra.push(values);
        let c = p.col;
        for (const v of values) {
          // Skip columns without an editable cell (read-only figures).
          while (c < p.rows[r].children.length && !cellAt(p.rows, r, c)) c++;
          const target = cellAt(p.rows, r, c);
          if (target) setCellValue(target, v);
          c++;
        }
      });
      if (extra.length) onExtraRows?.(extra, p.col, el);
    };
    root.addEventListener('keydown', onKey);
    root.addEventListener('paste', onPaste);
    return () => {
      root.removeEventListener('keydown', onKey);
      root.removeEventListener('paste', onPaste);
    };
  }, [ref, enabled, onExtraRows]);
}

/**
 * Save one field of a record from a sheet cell through the record's PATCH
 * endpoint. Empty text clears the field; numbers are checked before sending.
 */
export function saveField(path: string, field: string, kind: 'text' | 'int' | 'decimal' = 'text') {
  return async (value: string) => {
    const v = value.trim();
    let out: string | number | null = v === '' ? null : v;
    if (out !== null && kind !== 'text') {
      const n = Number(v.replace(/,/g, ''));
      if (!Number.isFinite(n)) throw new Error(t('Not a number'));
      out = kind === 'int' ? Math.round(n) : String(n);
    }
    return api(path, { method: 'PATCH', body: JSON.stringify({ [field]: out }) });
  };
}
