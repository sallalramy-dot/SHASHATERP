import type { Cell, CellWithRowAndCol, Image, Sheet } from '@fortune-sheet/core';
import { update as formatValue } from '@fortune-sheet/core';
import type ExcelJS from 'exceljs';

/**
 * Turns an .xlsx workbook into the spreadsheet component's sheets, keeping
 * what a person sees in Excel: every tab, values as Excel last calculated
 * them, formulas, number formats, fonts, fills, borders, alignment, merged
 * cells, column widths, row heights, frozen panes, hidden rows/columns and
 * pictures.
 */

type Argb = { argb?: string; theme?: number; tint?: number; indexed?: number };

// Excel's default palette for "indexed" colours (legacy files).
const INDEXED = [
  '000000',
  'FFFFFF',
  'FF0000',
  '00FF00',
  '0000FF',
  'FFFF00',
  'FF00FF',
  '00FFFF',
  '000000',
  'FFFFFF',
  'FF0000',
  '00FF00',
  '0000FF',
  'FFFF00',
  'FF00FF',
  '00FFFF',
  '800000',
  '008000',
  '000080',
  '808000',
  '800080',
  '008080',
  'C0C0C0',
  '808080',
  '9999FF',
  '993366',
  'FFFFCC',
  'CCFFFF',
  '660066',
  'FF8080',
  '0066CC',
  'CCCCFF',
  '000080',
  'FF00FF',
  'FFFF00',
  '00FFFF',
  '800080',
  '800000',
  '008080',
  '0000FF',
  '00CCFF',
  'CCFFFF',
  'CCFFCC',
  'FFFF99',
  '99CCFF',
  'FF99CC',
  'CC99FF',
  'FFCC99',
  '3366FF',
  '33CCCC',
  '99CC00',
  'FFCC00',
  'FF9900',
  'FF6600',
  '666699',
  '969696',
  '003366',
  '339966',
  '003300',
  '333300',
  '993300',
  '993366',
  '333399',
  '333333',
];
// Office default theme, used when the workbook carries none.
const DEFAULT_THEME = [
  'FFFFFF',
  '000000',
  'E7E6E6',
  '44546A',
  '4472C4',
  'ED7D31',
  'A5A5A5',
  'FFC000',
  '5B9BD5',
  '70AD47',
];

/** Theme colours of the workbook, in Excel's theme-index order (lt1, dk1, lt2, dk2, accent1-6). */
function themeColors(wb: ExcelJS.Workbook): string[] {
  const xml = (wb as unknown as { model?: { themes?: Record<string, string> } }).model?.themes
    ?.theme1;
  if (!xml) return DEFAULT_THEME;
  const scheme = /<a:clrScheme[\s\S]*?<\/a:clrScheme>/.exec(xml)?.[0];
  if (!scheme) return DEFAULT_THEME;
  const pick = (tag: string) => {
    const block = new RegExp(`<a:${tag}>([\\s\\S]*?)</a:${tag}>`).exec(scheme)?.[1] ?? '';
    return (
      /srgbClr val="([0-9A-Fa-f]{6})"/.exec(block)?.[1] ??
      /lastClr="([0-9A-Fa-f]{6})"/.exec(block)?.[1] ??
      null
    );
  };
  const order = [
    'lt1',
    'dk1',
    'lt2',
    'dk2',
    'accent1',
    'accent2',
    'accent3',
    'accent4',
    'accent5',
    'accent6',
  ];
  return order.map((t, i) => pick(t) ?? DEFAULT_THEME[i]!);
}

function applyTint(hex: string, tint = 0) {
  if (!tint) return hex;
  const ch = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const out = ch.map((c) => Math.round(tint < 0 ? c * (1 + tint) : c + (255 - c) * tint));
  return out.map((c) => Math.max(0, Math.min(255, c)).toString(16).padStart(2, '0')).join('');
}

function color(c: Argb | undefined, theme: string[]): string | undefined {
  if (!c) return undefined;
  let hex: string | undefined;
  if (c.argb) hex = c.argb.length === 8 ? c.argb.slice(2) : c.argb;
  else if (c.theme !== undefined) hex = theme[c.theme];
  else if (c.indexed !== undefined && c.indexed < INDEXED.length) hex = INDEXED[c.indexed];
  if (!hex) return undefined;
  return `#${applyTint(hex, c.tint)}`.toLowerCase();
}

const H_ALIGN: Record<string, number> = { center: 0, centerContinuous: 0, left: 1, right: 2 };
const V_ALIGN: Record<string, number> = { middle: 0, top: 1, bottom: 2 };
const BORDER: Record<string, number> = {
  thin: 1,
  hair: 2,
  dotted: 3,
  dashed: 4,
  dashDot: 5,
  dashDotDot: 6,
  double: 7,
  medium: 8,
  mediumDashed: 9,
  mediumDashDot: 10,
  mediumDashDotDot: 11,
  slantDashDot: 12,
  thick: 13,
};

/** Column width in Excel characters -> pixels (Calibri 11, as Excel draws it). */
export const colPx = (chars: number) => Math.round(chars * 7 + 5);
/** Row height in points -> pixels. */
export const rowPx = (pt: number) => Math.round((pt * 4) / 3);

/** Excel's serial number for a date (1900 system). */
const serial = (d: Date) => (d.getTime() - Date.UTC(1899, 11, 30)) / 86400000;

/** The value Excel last calculated for a cell, and its formula. */
function cellContent(cell: ExcelJS.Cell): { v: unknown; f?: string } {
  const value = cell.value as unknown;
  if (cell.type === 6 /* Formula */) {
    const formula = (cell as unknown as { formula?: string }).formula;
    const r = cell.result as unknown; // cell.value drops 0, '' and FALSE results
    const v = r && typeof r === 'object' && !(r instanceof Date) ? '#ERROR' : r;
    return { v: v ?? null, f: formula ? `=${formula}` : undefined };
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    if ('richText' in value)
      return {
        v: (value as { richText: { text: string }[] }).richText.map((t) => t.text).join(''),
      };
    if ('text' in value) return { v: (value as { text: unknown }).text };
    if ('error' in value) return { v: (value as { error: unknown }).error };
    return { v: null };
  }
  return { v: value ?? null };
}

export interface ConvertedWorkbook {
  sheets: Sheet[];
  /** Sheet id -> its name in the workbook (the id Excel's API addresses). */
  names: Record<string, string>;
}

export async function xlsxToSheets(buffer: ArrayBuffer): Promise<ConvertedWorkbook> {
  const { default: Excel } = await import('exceljs');
  const wb = new Excel.Workbook();
  await wb.xlsx.load(buffer);
  const theme = themeColors(wb);
  const names: Record<string, string> = {};
  const sheets = wb.worksheets.map((ws, order) => {
    const id = `s${ws.id}`;
    names[id] = ws.name;
    const celldata: CellWithRowAndCol[] = [];
    const merge: Record<string, { r: number; c: number; rs: number; cs: number }> = {};
    const borderInfo: unknown[] = [];
    const columnlen: Record<string, number> = {};
    const rowlen: Record<string, number> = {};
    const colhidden: Record<string, number> = {};
    const rowhidden: Record<string, number> = {};
    const defaultCol = ws.properties.defaultColWidth ?? 8.43;
    const defaultRow = ws.properties.defaultRowHeight ?? 15;

    for (let c = 1; c <= Math.max(ws.columnCount, 1); c++) {
      const col = ws.getColumn(c);
      if (col.width) columnlen[c - 1] = colPx(col.width);
      if (col.hidden) colhidden[c - 1] = 0;
    }
    // Merged ranges: the top-left cell carries the size, the others point to it.
    const masters = new Map<string, { r: number; c: number; rs: number; cs: number }>();
    for (const range of (ws as unknown as { model: { merges?: string[] } }).model.merges ?? []) {
      const [a, b] = range.split(':');
      const tl = ws.getCell(a!);
      const br = ws.getCell(b ?? a!);
      const m = {
        r: Number(tl.row) - 1,
        c: Number(tl.col) - 1,
        rs: Number(br.row) - Number(tl.row) + 1,
        cs: Number(br.col) - Number(tl.col) + 1,
      };
      merge[`${m.r}_${m.c}`] = m;
      masters.set(`${m.r}_${m.c}`, m);
    }

    ws.eachRow({ includeEmpty: true }, (row, rn) => {
      const r = rn - 1;
      if (row.height) rowlen[r] = rowPx(row.height);
      if (row.hidden) rowhidden[r] = 0;
      row.eachCell({ includeEmpty: true }, (cell, cn) => {
        const c = cn - 1;
        const out: Cell = {};
        if (cell.isMerged && cell.master && cell.master.address !== cell.address) {
          out.mc = { r: Number(cell.master.row) - 1, c: Number(cell.master.col) - 1 };
        } else {
          const m = masters.get(`${r}_${c}`);
          if (m) out.mc = m;
          const { v, f } = cellContent(cell);
          const fmt = cell.numFmt || 'General';
          if (f) out.f = f;
          if (v instanceof Date) {
            out.v = serial(v);
            out.ct = { fa: fmt === 'General' ? 'yyyy-mm-dd' : fmt, t: 'd' };
          } else if (typeof v === 'number') {
            out.v = v;
            out.ct = { fa: fmt, t: 'n' };
          } else if (typeof v === 'boolean') {
            out.v = v;
            out.ct = { fa: 'General', t: 'b' };
          } else if (v !== null && v !== undefined && v !== '') {
            out.v = String(v);
            out.ct = { fa: fmt === 'General' ? 'General' : '@', t: 's' };
          }
          if (out.v !== undefined) {
            let m: unknown = out.v;
            try {
              m = typeof out.v === 'number' ? formatValue(out.ct!.fa!, out.v) : out.v;
            } catch {
              m = out.v;
            }
            out.m = typeof m === 'string' || typeof m === 'number' ? m : String(out.v);
          }
        }
        const font = cell.font ?? {};
        if (font.bold) out.bl = 1;
        if (font.italic) out.it = 1;
        if (font.underline) out.un = 1;
        if (font.strike) out.cl = 1;
        if (font.size && font.size !== 11) out.fs = font.size;
        // Always name the font: the sheet's own default is Times New Roman.
        out.ff = font.name || 'Calibri';
        const fc = color(font.color as Argb, theme);
        if (fc && fc !== '#000000') out.fc = fc;
        const fill = cell.fill as { type?: string; pattern?: string; fgColor?: Argb } | undefined;
        if (fill?.type === 'pattern' && fill.pattern && fill.pattern !== 'none') {
          const bg = color(fill.fgColor, theme);
          if (bg) out.bg = bg;
        }
        const al = cell.alignment ?? {};
        if (al.horizontal && H_ALIGN[al.horizontal] !== undefined) out.ht = H_ALIGN[al.horizontal];
        out.vt = al.vertical && V_ALIGN[al.vertical] !== undefined ? V_ALIGN[al.vertical] : 2;
        if (al.wrapText) out.tb = '2';
        const b = cell.border ?? {};
        const side = (s?: { style?: string; color?: Argb }) =>
          s?.style
            ? { style: BORDER[s.style] ?? 1, color: color(s.color, theme) ?? '#000000' }
            : undefined;
        const edges = { l: side(b.left), r: side(b.right), t: side(b.top), b: side(b.bottom) };
        if (edges.l || edges.r || edges.t || edges.b)
          borderInfo.push({
            rangeType: 'cell',
            value: {
              row_index: r,
              col_index: c,
              ...Object.fromEntries(Object.entries(edges).filter(([, x]) => x)),
            },
          });
        if (Object.keys(out).length > 1 || out.vt !== 2) celldata.push({ r, c, v: out });
      });
    });

    const view = ws.views?.[0] as
      { state?: string; xSplit?: number; ySplit?: number; showGridLines?: boolean } | undefined;
    let frozen: Sheet['frozen'];
    if (view?.state === 'frozen' && (view.xSplit || view.ySplit))
      frozen = {
        type: 'rangeBoth',
        range: { row_focus: (view.ySplit ?? 0) - 1, column_focus: (view.xSplit ?? 0) - 1 },
      };

    // Pictures (logos on quote tabs), placed by their top-left anchor.
    const images: Image[] = [];
    const left = (col: number) => {
      let x = 0;
      for (let i = 0; i < Math.floor(col); i++) x += columnlen[i] ?? colPx(defaultCol);
      return x + (col % 1) * (columnlen[Math.floor(col)] ?? colPx(defaultCol));
    };
    const top = (row: number) => {
      let y = 0;
      for (let i = 0; i < Math.floor(row); i++) y += rowlen[i] ?? rowPx(defaultRow);
      return y + (row % 1) * (rowlen[Math.floor(row)] ?? rowPx(defaultRow));
    };
    for (const img of ws.getImages()) {
      const media = wb.getImage(Number(img.imageId)) as {
        buffer?: ArrayBuffer | Uint8Array;
        base64?: string;
        extension?: string;
      };
      const range = img.range as unknown as {
        tl: { col: number; row: number };
        br?: { col: number; row: number };
        ext?: { width: number; height: number };
      };
      let src = media.base64
        ? `data:image/${media.extension};base64,${media.base64.replace(/^data:[^,]+,/, '')}`
        : '';
      if (!src && media.buffer) {
        const bytes = new Uint8Array(media.buffer as ArrayBuffer);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
        src = `data:image/${media.extension === 'jpg' ? 'jpeg' : media.extension};base64,${btoa(bin)}`;
      }
      if (!src) continue;
      const x = left(range.tl.col);
      const y = top(range.tl.row);
      const w = range.ext?.width ?? (range.br ? left(range.br.col) - x : 120);
      const h = range.ext?.height ?? (range.br ? top(range.br.row) - y : 60);
      images.push({
        id: `img${img.imageId}_${images.length}`,
        src,
        left: x,
        top: y,
        width: w,
        height: h,
      });
    }

    const sheet: Sheet = {
      id,
      name: ws.name,
      order,
      status: order === 0 ? 1 : 0,
      hide: ws.state === 'visible' || !ws.state ? 0 : 1,
      celldata,
      images,
      row: Math.max(ws.rowCount + 20, 60),
      column: Math.max(ws.columnCount + 5, 26),
      defaultColWidth: colPx(defaultCol),
      defaultRowHeight: rowPx(defaultRow),
      showGridLines: view?.showGridLines === false ? 0 : 1,
      config: { merge, borderInfo, columnlen, rowlen, colhidden, rowhidden },
      ...(frozen ? { frozen } : {}),
    };
    const tab = (ws.properties as { tabColor?: Argb }).tabColor;
    const tc = color(tab, theme);
    if (tc) sheet.color = tc;
    return sheet;
  });
  // The first visible tab is the one shown.
  const first = sheets.findIndex((s) => !s.hide);
  sheets.forEach((s, i) => (s.status = i === Math.max(first, 0) ? 1 : 0));
  return { sheets, names };
}
