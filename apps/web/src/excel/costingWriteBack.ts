import { GraphWorkbook, type MicrosoftApp } from './graphEdit';

/**
 * Writes an edit made on the ERP's costing screen into the costing workbook
 * in OneDrive, through Excel, so the ERP and the workbook stay one quotation:
 * changed inputs go into their cells, removed lines are deleted, and new
 * lines are inserted inside the line block with the formulas of the line
 * above. Excel then recalculates, saves, and the ERP reads the saved
 * workbook back as the next revision.
 */

export interface LayoutTab {
  tab: string;
  header_row: number;
  columns: Record<string, number>;
  lines: { row: number; model: string | null; description: string | null; formulas: string[] }[];
  end_row: number;
  usd_rate_cell: { row: number; col: number } | null;
}

type Line = Record<string, unknown> & { _src?: number };
export interface Option {
  tab: string;
  usd_rate?: number | null;
  lines: Line[];
  [k: string]: unknown;
}

/** The inputs the ERP's costing screen edits, in the order they are written. */
export const INPUTS = [
  'model',
  'description',
  'quantity',
  'unit_cost',
  'supplier_discount',
  'shipping_pct',
  'margin',
] as const;

const same = (a: unknown, b: unknown) =>
  typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 1e-9 : (a ?? '') === (b ?? '');

export interface WriteResult {
  cells: number;
  added: number;
  removed: number;
  /** Things that could not be written, in words for the person. */
  skipped: string[];
}

export async function writeCostingToExcel(
  app: MicrosoftApp,
  file: { drive_id: string; item_id: string },
  layout: LayoutTab[],
  before: Option[],
  after: Option[],
): Promise<WriteResult> {
  const x = new GraphWorkbook(app, file.drive_id, file.item_id);
  const out: WriteResult = { cells: 0, added: 0, removed: 0, skipped: [] };
  try {
    for (const o of after) {
      const prev = before.find((p) => p.tab === o.tab);
      const L = layout.find((t) => t.tab === o.tab);
      if (!prev) continue;
      if (!L) {
        out.skipped.push(`Tab "${o.tab}" is no longer a costing tab in the workbook`);
        continue;
      }
      // The workbook must still hold the lines this edit started from.
      const matches =
        L.lines.length === prev.lines.length &&
        L.lines.every((l, i) => same(l.model, prev.lines[i]!.model ?? null));
      if (!matches) {
        out.skipped.push(
          `Tab "${o.tab}" was changed in Excel since: open the sheet to make this edit there`,
        );
        continue;
      }
      const lastCol = Math.max(...Object.values(L.columns));
      const settable = (i: number, f: string) =>
        f in L.columns && !L.lines[i]!.formulas.includes(f);

      // 1. Changed inputs of existing lines.
      for (const l of o.lines) {
        if (l._src === undefined) continue;
        const was = prev.lines[l._src]!;
        for (const f of INPUTS) {
          if (same(l[f], was[f])) continue;
          if (!settable(l._src, f)) {
            if (f in L.columns)
              out.skipped.push(
                `${o.tab}: ${f.replace(/_/g, ' ')} of line ${l._src + 1} is a formula in Excel`,
              );
            continue;
          }
          await x.setCell(
            o.tab,
            L.lines[l._src]!.row - 1,
            L.columns[f]!,
            (l[f] ?? null) as string | number | null,
          );
          out.cells++;
        }
      }
      if (!same(o.usd_rate, prev.usd_rate) && L.usd_rate_cell && typeof o.usd_rate === 'number') {
        await x.setCell(o.tab, L.usd_rate_cell.row - 1, L.usd_rate_cell.col, o.usd_rate);
        out.cells++;
      }

      // 2. Removed lines, from the bottom up so the rows above keep their numbers.
      const kept = new Set(o.lines.map((l) => l._src).filter((i) => i !== undefined));
      const rows = L.lines.map((l) => l.row);
      const gone = rows.filter((_, i) => !kept.has(i)).sort((a, b) => b - a);
      for (const r of gone) {
        await x.remove(o.tab, 'row', r - 1, r - 1);
        out.removed++;
      }

      // 3. New lines: inserted above the last line, so totals that sum the
      //    line block take them in, then the last line moved back to the end.
      const added = o.lines.filter((l) => l._src === undefined);
      if (added.length) {
        const left = rows.filter((r) => !gone.includes(r));
        if (!left.length) {
          out.skipped.push(`${o.tab}: add lines in Excel when every earlier line was removed`);
          continue;
        }
        const lastRow =
          left[left.length - 1]! - gone.filter((r) => r < left[left.length - 1]!).length;
        const lastSrc = L.lines.findIndex((l) => l.row === left[left.length - 1]);
        const r0 = lastRow - 1; // 0-based row of the last line
        await x.insert(o.tab, 'row', r0, added.length);
        // Read the last line where it now sits, with its formulas already adjusted by Excel.
        const lastCells = await x.rowR1C1(o.tab, r0 + added.length, lastCol);
        const formulaCols = new Set(L.lines[lastSrc]!.formulas.map((f) => L.columns[f]));
        const fresh = added.map((l) =>
          lastCells.map((v, c) => {
            const f = Object.entries(L.columns).find(([, col]) => col === c)?.[0];
            if (formulaCols.has(c) || (typeof v === 'string' && v.startsWith('='))) return v;
            if (f && (INPUTS as readonly string[]).includes(f)) return l[f] ?? '';
            return '';
          }),
        );
        // Rows r0..r0+n: the last line back in its place, then the new lines after it.
        await x.setRowsR1C1(o.tab, r0, [lastCells, ...fresh]);
        out.added += added.length;
      }
    }
  } finally {
    await x.close();
  }
  return out;
}
