/**
 * Excel in and out. ExcelJS is loaded only when someone exports or imports,
 * so it does not slow down the first page load.
 */

export interface SheetColumn {
  label: string;
  kind?: 'text' | 'number' | 'money' | 'date';
}

/** Write rows to an .xlsx file and download it. */
export async function downloadXlsx(
  fileName: string,
  sheetName: string,
  columns: SheetColumn[],
  rows: (string | number | null | undefined)[][],
) {
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  book.creator = 'SHASHAT ERP';
  book.created = new Date();
  const sheet = book.addWorksheet(sheetName.slice(0, 31) || 'Sheet1', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  sheet.columns = columns.map((c) => ({
    header: c.label,
    width: Math.min(48, Math.max(10, c.label.length + 4)),
    style:
      c.kind === 'money'
        ? { numFmt: '#,##0.00' }
        : c.kind === 'date'
          ? { numFmt: 'dd/mm/yyyy' }
          : {},
  }));
  for (const r of rows)
    sheet.addRow(
      r.map((v, i) => {
        const kind = columns[i]?.kind;
        if (v === null || v === undefined || v === '') return null;
        if (kind === 'number' || kind === 'money') return Number(v);
        if (kind === 'date') {
          const d = new Date(String(v).length === 10 ? `${v}T00:00:00` : String(v));
          return Number.isNaN(d.getTime()) ? String(v) : d;
        }
        return v;
      }),
    );
  // Fit columns to their content (within limits) and style the header.
  sheet.columns.forEach((col, i) => {
    let w = columns[i].label.length;
    col.eachCell?.({ includeEmpty: false }, (cell) => {
      const v = cell.value;
      const len = v instanceof Date ? 10 : String(v ?? '').length;
      if (len > w) w = len;
    });
    col.width = Math.min(48, Math.max(10, w + 2));
  });
  const head = sheet.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF13294B' } };
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

  const buffer = await book.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName.endsWith('.xlsx') ? fileName : `${fileName}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** Read the first sheet of an .xlsx file into rows of text keyed by header. */
export async function readXlsx(file: File): Promise<{ headers: string[]; rows: string[][] }> {
  if (file.size > 10 * 1024 * 1024) throw new Error('The file is larger than 10 MB.');
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await file.arrayBuffer());
  const sheet = book.worksheets[0];
  if (!sheet) throw new Error('The file has no sheets.');
  const text = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'object') {
      const o = v as { text?: string; result?: unknown; richText?: { text: string }[] };
      if (o.richText) return o.richText.map((r) => r.text).join('');
      if (o.text !== undefined) return String(o.text);
      if (o.result !== undefined) return text(o.result);
      return '';
    }
    return String(v).trim();
  };
  const all: string[][] = [];
  sheet.eachRow({ includeEmpty: false }, (row) => {
    const values = (row.values as unknown[]).slice(1).map(text);
    if (values.some((v) => v !== '')) all.push(values);
  });
  const [headers = [], ...rows] = all;
  if (rows.length > 2000) throw new Error('Import at most 2,000 rows at a time.');
  return { headers, rows };
}

/** Parse text copied from Excel (tab-separated rows). */
export function parsePasted(text: string): string[][] {
  return text
    .replace(/\r/g, '')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => l.split('\t').map((c) => c.trim()));
}
