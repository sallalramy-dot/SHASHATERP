import ExcelJS from 'exceljs';

/**
 * Reads a SHASHAT costing workbook (the QT-NNN workbook behind a quotation):
 * every costing tab with its lines and totals, and the customer quote tabs.
 * The same rules as tools/migration/costing.py, so a workbook saved in Excel
 * comes back into the ERP exactly as the import read it.
 */

type Cell = string | number | boolean | Date | null;
type Row = Cell[];

// Header text -> field. Matched in order; the first rule that fits a header wins.
const COLUMNS: [string, RegExp][] = [
  ['article_id', /^article/i],
  ['client_description', /client desc/i],
  ['model', /^model|part n/i],
  ['description', /description/i],
  ['quantity', /^qty|quantity/i],
  ['unit_cost', /^unit cost/i],
  ['supplier_discount', /supplier disc/i],
  ['discounted_unit_cost', /^discounted unit/i],
  ['shipping_pct', /shipping estimate cost|shipping %/i],
  ['unit_cost_delivered', /^u\.?\s*c\.?.*shipping/i],
  ['total_cost_delivered', /total discounted cost incl/i],
  ['total_cost', /^total discounted cost/i],
  ['margin', /^margin/i],
  ['unit_price_exworks', /^u\.?\s*p\.?\s*ex/i],
  ['unit_price_delivered', /^u\.?\s*p\.?.*incl/i],
  ['total_price_delivered', /^total \(?incl|^total.*shipping/i],
  ['total_aed', /aed/i],
  ['total_price_exworks', /^total ex/i],
  ['comments', /comment/i],
];
const NUMERIC = new Set([
  'quantity',
  'unit_cost',
  'supplier_discount',
  'discounted_unit_cost',
  'shipping_pct',
  'unit_cost_delivered',
  'total_cost',
  'total_cost_delivered',
  'margin',
  'unit_price_exworks',
  'unit_price_delivered',
  'total_price_exworks',
  'total_price_delivered',
  'total_aed',
]);

// Like Python's round(v, 4): rounds the exact binary value, so figures match the import.
const round4 = (v: number) => Number(v.toFixed(4));

export function num(v: Cell | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? round4(v) : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v !== 'string') return null;
  const s = v.replace(/,/g, '').trim();
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return null;
  return round4(Number(s));
}

const str = (v: Cell): string =>
  v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : String(v);

export function text(v: Cell | undefined): string | null {
  if (v === null || v === undefined || v === '') return null;
  return str(v).replace(/\s+/g, ' ').trim();
}

const joinRow = (r: Row) =>
  r
    .filter((v) => v !== null && v !== undefined)
    .map(str)
    .join(' ');

/** A cell's value as the workbook last calculated it (like openpyxl data_only). */
function cellValue(cell: ExcelJS.Cell): Cell {
  if (cell.type === ExcelJS.ValueType.Formula) {
    // `cell.value` drops a falsy result (0, '' or FALSE); `cell.result` keeps it.
    const r = cell.result as unknown;
    if (r === undefined || r === null || r === '') return null;
    if (typeof r === 'object' && !(r instanceof Date)) return null; // #error results
    return r as Cell;
  }
  const v = cell.value;
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if ('richText' in v)
      return (v as ExcelJS.CellRichTextValue).richText.map((t) => t.text).join('');
    if ('text' in v) {
      const t = (v as { text: unknown }).text;
      return typeof t === 'string' ? t : null;
    }
  }
  return null;
}

/** The rows of a sheet as plain values, 0-indexed; merged cells only at their top-left. */
function sheetRows(ws: ExcelJS.Worksheet, maxRow?: number): Row[] {
  const rows: Row[] = [];
  const last = Math.min(ws.rowCount, maxRow ?? Infinity);
  let width = 0;
  for (let r = 1; r <= last; r++) {
    const out: Row = [];
    ws.getRow(r).eachCell({ includeEmpty: false }, (cell, col) => {
      if (cell.isMerged && cell.master && cell.master.address !== cell.address) return;
      out[col - 1] = cellValue(cell);
    });
    width = Math.max(width, out.length);
    rows.push(out);
  }
  // Pad like openpyxl, which gives every row the sheet's width.
  return rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? null));
}

function headerMap(row: Row) {
  const cols: Record<string, number> = {};
  row.forEach((v, i) => {
    const h = text(v);
    if (!h) return;
    for (const [field, rx] of COLUMNS) {
      if (!(field in cols) && rx.test(h)) {
        cols[field] = i;
        break;
      }
    }
  });
  return cols;
}

/** Where the first number to the right of (or below) a cell whose text matches label sits. */
function labelCell(rows: Row[], label: RegExp, below = false): [number, number] | null {
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    for (let c = 0; c < row.length; c++) {
      const v = row[c];
      if (typeof v === 'string' && label.test(v)) {
        if (below && r + 1 < rows.length) {
          const x = c < rows[r + 1]!.length ? num(rows[r + 1]![c]) : null;
          if (x !== null) return [r + 1, c];
        }
        for (let d = c + 1; d < row.length; d++) if (num(row[d]!) !== null) return [r, d];
      }
    }
  }
  return null;
}

/** First number to the right of (or below) a cell whose text matches label. */
function labelValue(rows: Row[], label: RegExp, below = false) {
  const at = labelCell(rows, label, below);
  return at ? num(rows[at[0]]![at[1]]) : null;
}

export interface CostingTab {
  tab: string;
  lines: Record<string, unknown>[];
  total_cost?: number;
  total_price?: number;
  gross_margin_exworks?: number;
  gross_margin_delivered?: number;
  usd_rate?: number;
  notes?: string[];
  [k: string]: unknown;
}

/** Where a costing tab's figures sit in the sheet, to write ERP edits back into it. */
export interface CostingLayout {
  tab: string;
  /** Excel row numbers (from 1) and column indexes (from 0). */
  header_row: number;
  columns: Record<string, number>;
  /** The row of each line the ERP reads, in the ERP's order; formulas: fields computed by Excel. */
  lines: { row: number; model: string | null; description: string | null; formulas: string[] }[];
  /** The first row below the lines (the totals block). */
  end_row: number;
  usd_rate_cell: { row: number; col: number } | null;
}

function costingTab(ws: ExcelJS.Worksheet, layout?: CostingLayout[]): CostingTab | null {
  const rows = sheetRows(ws);
  const head = rows
    .slice(0, 15)
    .findIndex(
      (r) =>
        r.filter((v) => typeof v === 'string' && /unit cost|quantity|margin/i.test(v)).length >= 3,
    );
  if (head < 0) return null;
  const cols = headerMap(rows[head]!);
  if (!('quantity' in cols) || !('unit_cost' in cols || 'total_cost' in cols)) return null;
  const lines: Record<string, unknown>[] = [];
  const at: CostingLayout['lines'] = [];
  let end = rows.length;
  for (let i = head + 1; i < rows.length; i++) {
    const r = rows[i]!;
    if (/shipping & customs estimates|total cost/i.test(joinRow(r))) {
      end = i;
      break;
    }
    const line: Record<string, unknown> = {};
    for (const [f, c] of Object.entries(cols)) {
      const v = c < r.length ? r[c] : null;
      line[f] = NUMERIC.has(f) ? num(v) : text(v);
    }
    // Later templates put the AED total incl. shipping under the Comments heading.
    const commentNum = num(line.comments as Cell);
    if (commentNum !== null) {
      line.total_aed_delivered = commentNum;
      delete line.comments;
    }
    if (!(line.model || line.description) || line.quantity === null || line.quantity === undefined)
      continue;
    if (/special project discount/i.test(String(line.description || line.model)))
      line.discount_line = true;
    at.push({
      row: i + 1,
      model: (line.model as string | null) ?? null,
      description: (line.description as string | null) ?? null,
      formulas: Object.entries(cols)
        .filter(([, c]) => ws.getCell(i + 1, c + 1).type === ExcelJS.ValueType.Formula)
        .map(([f]) => f),
    });
    lines.push(Object.fromEntries(Object.entries(line).filter(([, v]) => v !== null)));
  }
  const tail = rows.slice(end);
  const summary: Record<string, number | null> = {
    total_cost: labelValue(tail, /^total cost$/i),
    total_price: labelValue(tail, /^total price$/i),
    gross_margin_exworks: labelValue(tail, /gross margin\s*\(?ex/i),
    gross_margin_delivered: labelValue(tail, /gross margin incl/i),
    usd_rate: labelValue(tail, /usd exchange rate/i, true),
  };
  // The extended-warranty block sits below the totals; keep it as extra lines.
  const extra = tail
    .filter((r) => /warranty/i.test(joinRow(r)) && r.some((v) => !!num(v)))
    .map((r) => joinRow(r).slice(0, 200));
  const sheet: CostingTab = { tab: ws.name, lines };
  if (layout && lines.length) {
    const rate = labelCell(tail, /usd exchange rate/i, true);
    layout.push({
      tab: ws.name,
      header_row: head + 1,
      columns: cols,
      lines: at,
      end_row: end + 1,
      usd_rate_cell: rate ? { row: end + rate[0] + 1, col: rate[1] } : null,
    });
  }
  for (const [k, v] of Object.entries(summary)) if (v !== null) sheet[k] = v;
  if (extra.length) sheet.notes = extra;
  return sheet;
}

export interface QuoteTab {
  tab: string;
  project?: string;
  quote_ref?: string;
  date?: string;
  total?: number;
}

/** Project name, date and the customer-facing total from a quote tab. */
function quoteTab(ws: ExcelJS.Worksheet): QuoteTab | null {
  const rows = sheetRows(ws, 80);
  const flat: [number, number, Cell][] = [];
  rows.forEach((r, i) =>
    r.forEach((v, j) => {
      if (v !== null && v !== '') flat.push([i, j, v]);
    }),
  );
  if (!flat.some(([, , v]) => typeof v === 'string' && v.trim().toUpperCase() === 'QUOTATION'))
    return null;
  const out: QuoteTab = { tab: ws.name };
  for (const [, , v] of flat) {
    if (typeof v === 'string') {
      const p = /Project Name:\s*(.+)/.exec(v);
      if (p && !out.project) out.project = text(p[1]!) ?? undefined;
      const q = /Quote Ref:\s*(SHA-QT-\d\d-\d+)/.exec(v);
      if (q) out.quote_ref = q[1];
    }
    if (v instanceof Date && !out.date) out.date = v.toISOString().slice(0, 10);
  }
  for (const [i, j, v] of flat) {
    if (typeof v === 'string' && /total amount|grand total|after discount|^\s*total\s*$/i.test(v)) {
      const vals = rows[i]!.slice(j + 1)
        .map(num)
        .filter((x): x is number => !!x);
      if (vals.length) out.total = vals[vals.length - 1];
    }
  }
  return out;
}

export interface CostingWorkbook {
  options: CostingTab[];
  quote_tabs: QuoteTab[];
  title: string | null;
  date: string | null;
  currency: 'AED' | 'USD';
  net: string | null;
  gross_margin: number | null;
  option_count: number;
  line_count: number;
  flags: string[];
}

/** Read a costing workbook from a buffer (an .xlsx/.xlsm file). */
export async function readCostingWorkbook(
  buffer: Buffer | ArrayBuffer,
  ref: string,
): Promise<CostingWorkbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as ArrayBuffer);
  const options: CostingTab[] = [];
  const quotes: QuoteTab[] = [];
  const flags: string[] = [];
  for (const ws of wb.worksheets) {
    try {
      const c = costingTab(ws);
      if (c && c.lines.length) {
        options.push(c);
        continue;
      }
      const q = quoteTab(ws);
      if (q) quotes.push(q);
    } catch (e) {
      flags.push(`Tab "${ws.name}" could not be read: ${(e as Error).message}`);
    }
  }
  if (!options.length) flags.push('No costing tab found in this workbook: open it to check');
  const refs = [...new Set(quotes.map((q) => q.quote_ref).filter((r): r is string => !!r))];
  if (refs.length && !refs.includes(ref))
    flags.push(
      `Quote tabs carry ${refs.sort().join(', ')}, not ${ref}: the workbook may be reused from another quote`,
    );
  const best = options[0];
  // Costs stay in the supplier currency (mostly USD); the AED column, when the
  // tab has one, is what the customer was quoted ex works.
  const aed = (best?.lines ?? []).reduce(
    (n, l) => n + (l.discount_line ? 0 : Number(l.total_aed ?? 0) || 0),
    0,
  );
  return {
    options,
    quote_tabs: quotes,
    title: quotes.find((q) => q.project)?.project ?? null,
    date: quotes.find((q) => q.date)?.date ?? null,
    currency: aed ? 'AED' : best?.usd_rate ? 'USD' : 'AED',
    net: aed ? aed.toFixed(2) : best?.total_price ? best.total_price.toFixed(2) : null,
    gross_margin: best?.gross_margin_exworks ?? null,
    option_count: options.length,
    line_count: options.reduce((n, o) => n + o.lines.length, 0),
    flags,
  };
}

/** Where each costing tab's lines and inputs sit, for writing ERP edits into the workbook. */
export async function readCostingLayout(buffer: Buffer | ArrayBuffer): Promise<CostingLayout[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as ArrayBuffer);
  const out: CostingLayout[] = [];
  for (const ws of wb.worksheets) {
    try {
      costingTab(ws, out);
    } catch {
      // A tab the reader cannot follow is simply not written to.
    }
  }
  return out;
}
