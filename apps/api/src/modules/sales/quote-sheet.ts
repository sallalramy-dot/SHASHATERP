import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import ExcelJS from 'exceljs';
import { cellValue, type Cell } from '../migration/costing-workbook';
import { costOption, CostingError } from './costing';
import type { ImportedQuote } from './costing-import';
import type { LineInput, OptionInput, SectionInput } from './quotations.service';

/**
 * The ERP's copy of a quote's costing sheet (QUO-1; rules agreed with Rami
 * on 3 Dec 2026). The ERP is the master record and rewrites this workbook in
 * the deal's OneDrive folder on every save: one tab per option with the
 * costing inputs, Excel formulas that price them the way the ERP does, and
 * a Rates tab. The sheets are protected without a password, so they are
 * read-only unless a person deliberately unprotects them to work in Excel
 * while the ERP cannot be used. What is saved in Excel comes back only when
 * a person compares it with the quote and imports it.
 */

export const SHEET_MARK = 'shashat-erp-quote-sheet:1';
const TOTALS_MARK = 'erp:totals';
export const RATES_TAB = 'Rates';
const HEADER_ROW = 8;
const FIRST_LINE = 9;
const RATE_ROWS = 50;
/** File names of the ERP's copies, so they are never read as an old SHASHAT workbook. */
export const ERP_COPY_NAME = / Costing \(ERP\)\.xlsx$/i;
export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export interface SheetLine {
  /** The ERP line; null for a row added in Excel. */
  id: string | null;
  section: string;
  model: string | null;
  description: string;
  quantity: string;
  uom: string;
  costCurrency: string;
  /** Null for a line costed as a share of the option's cost. */
  unitCost: string | null;
  supplierDiscountPct: string;
  shippingPct: string;
  marginPct: string;
  /** Percent of the option's ex-works cost (an extended warranty), or null. */
  costPercent: string | null;
  unitPriceOverride: string | null;
}
export interface SheetOption {
  id: string | null;
  name: string;
  tab: string;
  /** Null when the sheet's price basis could not be read (the quote's stays). */
  priceBasis: 'delivered' | 'ex_works' | null;
  discountPct: string;
  lines: SheetLine[];
}
export interface QuoteSheet {
  quotationId: string | null;
  number: string | null;
  revision: number | null;
  fxRates: Record<string, string>;
  options: SheetOption[];
  notes: string[];
}

// ---------------------------------------------------------------------------
// The same figures, however they were typed: what the writer, the reader and
// the comparison agree on.
// ---------------------------------------------------------------------------

const dec = (v: unknown, dp: number): string | null => {
  if (v === null || v === undefined || v === '') return null;
  try {
    const d = new Decimal(v as Decimal.Value);
    return d.isFinite() ? d.toDecimalPlaces(dp).toString() : null;
  } catch {
    return null;
  }
};
const flat = (v: unknown) =>
  (v === null || v === undefined ? '' : String(v)).replace(/\s+/g, ' ').trim();

export function canonLine(l: SheetLine) {
  const costPercent = dec(l.costPercent, 4);
  return {
    section: flat(l.section) || 'Scope of supply',
    model: flat(l.model) || null,
    description: flat(l.description),
    quantity: dec(l.quantity, 4) ?? '0',
    uom: (flat(l.uom) || 'EA').toUpperCase(),
    costCurrency: costPercent !== null ? 'AED' : (flat(l.costCurrency) || 'AED').toUpperCase(),
    unitCost: costPercent !== null ? null : (dec(l.unitCost, 6) ?? '0'),
    supplierDiscountPct: dec(l.supplierDiscountPct, 4) ?? '0',
    shippingPct: dec(l.shippingPct, 4) ?? '0',
    marginPct: dec(l.marginPct, 4) ?? '0',
    costPercent,
    unitPriceOverride: dec(l.unitPriceOverride, 4),
  };
}

const canonRates = (rates: Record<string, string>) =>
  Object.entries(rates)
    .map(([c, r]) => [c.toUpperCase(), dec(r, 6)] as const)
    .filter(([c, r]) => c !== 'AED' && r !== null)
    .sort(([a], [b]) => a.localeCompare(b));

/** A fingerprint of what a person can change in the sheet: a re-save without changes keeps it. */
export function sheetHash(sheet: Pick<QuoteSheet, 'fxRates' | 'options'>) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        rates: canonRates(sheet.fxRates),
        options: sheet.options.map((o) => ({
          id: o.id,
          name: flat(o.name),
          basis: o.priceBasis,
          discount: dec(o.discountPct, 4) ?? '0',
          lines: o.lines.map((l) => [l.id, canonLine(l)]),
        })),
      }),
    )
    .digest('hex');
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** A line as the ERP costed it, for the sheet's computed columns. */
export interface CostedSheetLine extends SheetLine {
  rate: string;
  unitCostExWorks: string;
  unitCostDelivered: string;
  unitPrice: string;
  lineTotal: string;
  lineCost: string;
}
export interface SheetSource {
  quotationId: string;
  number: string;
  revision: number;
  status: string;
  projectName: string;
  customer: string;
  currency: string;
  /** When and in which time zone, as people read it. */
  writtenAt: Date;
  timeZone: string;
  fxRates: Record<string, string>;
  options: (Omit<SheetOption, 'lines' | 'priceBasis'> & {
    priceBasis: 'delivered' | 'ex_works';
    subtotal: string;
    discountAmount: string;
    netTotal: string;
    cost: string;
    marginPct: string | null;
    lines: CostedSheetLine[];
  })[];
  /** Protect the sheets (read-only until a person unprotects them). */
  protect: boolean;
}

const BASIS_LABEL = { delivered: 'Delivered', ex_works: 'Ex works' } as const;
const n = (v: string | null | undefined) => (v === null || v === undefined ? null : Number(v));
const frac = (v: string | null | undefined) =>
  v === null || v === undefined ? null : Number(v) / 100;

/** A tab name Excel accepts, unique in the workbook. */
function tabName(name: string, used: Set<string>) {
  const base =
    name
      .replace(/[:\\/?*[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^'+|'+$/g, '')
      .slice(0, 31)
      .trim() || 'Option';
  let tab = base;
  for (let i = 2; used.has(tab.toLowerCase()) || tab.toLowerCase() === RATES_TAB.toLowerCase(); i++)
    tab = `${base.slice(0, 31 - String(i).length - 1)} ${i}`;
  used.add(tab.toLowerCase());
  return tab;
}

/** The ERP's costing copy of a quote, as an .xlsx file. */
export async function buildQuoteSheet(src: SheetSource): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'SHASHAT ERP';
  wb.created = src.writtenAt;
  wb.calcProperties.fullCalcOnLoad = true;
  const when = new Intl.DateTimeFormat('en-GB', {
    timeZone: src.timeZone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(src.writtenAt);
  const cur = src.currency;
  const used = new Set<string>();
  const money = '#,##0.00';
  const pct = '0.00%';
  const protect = async (ws: ExcelJS.Worksheet) => {
    if (src.protect)
      await ws.protect('', {
        selectLockedCells: true,
        selectUnlockedCells: true,
        formatColumns: true,
        formatRows: true,
      });
  };
  for (const o of src.options) {
    const ws = wb.addWorksheet(tabName(o.name, used));
    ws.views = [{ state: 'frozen', ySplit: HEADER_ROW }];
    // Column A (hidden) carries what the ERP needs to read the sheet back.
    ws.getCell('A1').value = SHEET_MARK;
    ws.getCell('A2').value = src.quotationId;
    ws.getCell('A3').value = src.number;
    ws.getCell('A4').value = src.revision;
    ws.getCell('A5').value = o.id;
    ws.getCell('B1').value =
      `${src.number}${src.revision ? ` rev ${src.revision}` : ''} · ${src.projectName}`;
    ws.getCell('B1').font = { bold: true, size: 14 };
    ws.getCell('B2').value = `Customer: ${src.customer} · Status: ${src.status.replace(/_/g, ' ')}`;
    ws.getCell('B3').value =
      `Written by SHASHAT ERP on ${when} (${src.timeZone} time). The ERP is the master record: changes saved here do not change the quote.`;
    ws.getCell('B3').font = { bold: true, color: { argb: 'FF9C2A00' } };
    ws.getCell('B4').value =
      'If the ERP cannot be used: Review > Unprotect Sheet and work here (to add a line, copy a line row and insert it above the totals). Then open the quote in the ERP and use "Compare with the quote" to bring the changes in.';
    ws.getCell('B5').value = 'Option';
    ws.getCell('C5').value = o.name;
    ws.getCell('B6').value = 'Price basis';
    ws.getCell('C6').value = BASIS_LABEL[o.priceBasis];
    ws.getCell('C6').dataValidation = {
      type: 'list',
      allowBlank: false,
      formulae: ['"Delivered,Ex works"'],
    };
    ws.getCell('B7').value = 'Project discount';
    ws.getCell('C7').value = frac(o.discountPct);
    ws.getCell('C7').numFmt = pct;
    for (const c of ['B5', 'B6', 'B7']) ws.getCell(c).font = { bold: true };

    const header = [
      'ERP line',
      'Section',
      'Model',
      'Description',
      'Quantity',
      'UoM',
      'Currency',
      'Unit cost',
      'Supplier discount',
      'Shipping estimate',
      'Margin',
      'Cost % of option cost',
      `Price override (${cur})`,
      `Rate to ${cur}`,
      `Unit cost after discount (${cur})`,
      `Unit cost delivered (${cur})`,
      `Unit price (${cur})`,
      `Line total (${cur})`,
      `Line cost (${cur})`,
    ];
    const head = ws.getRow(HEADER_ROW);
    head.values = header;
    head.font = { bold: true };
    head.alignment = { wrapText: true, vertical: 'middle' };
    head.eachCell((c) => {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7EEF7' } };
    });
    const widths = [12, 18, 18, 48, 10, 7, 9, 13, 11, 11, 9, 11, 14, 10, 14, 14, 14, 16, 16];
    widths.forEach((w, i) => (ws.getColumn(i + 1).width = w));
    ws.getColumn(1).hidden = true;

    let r = FIRST_LINE;
    const lookup = `Rates!$A$2:$B$${RATE_ROWS + 1}`;
    for (const l of o.lines) {
      const percent = l.costPercent !== null;
      const disc = Number(l.supplierDiscountPct) / 100;
      // A share-of-cost line shows the cost the ERP worked out (in the quote currency).
      const unitCost = percent
        ? disc < 1
          ? Number(l.unitCostExWorks) / (1 - disc)
          : 0
        : n(l.unitCost);
      const row = ws.getRow(r);
      row.values = [
        l.id,
        l.section,
        l.model,
        l.description,
        n(l.quantity),
        l.uom,
        percent ? cur : l.costCurrency,
        unitCost,
        frac(l.supplierDiscountPct),
        frac(l.shippingPct),
        frac(l.marginPct),
        frac(l.costPercent),
        n(l.unitPriceOverride),
      ];
      const basis = `IF($C$6="Ex works",O${r},P${r})`;
      ws.getCell(r, 14).value = {
        formula: `IF(G${r}="${cur}",1,IFERROR(VLOOKUP(G${r},${lookup},2,FALSE),0))`,
        result: Number(l.rate),
      };
      ws.getCell(r, 15).value = {
        formula: `H${r}*N${r}*(1-I${r})`,
        result: Number(l.unitCostExWorks),
      };
      ws.getCell(r, 16).value = { formula: `O${r}*(1+J${r})`, result: Number(l.unitCostDelivered) };
      ws.getCell(r, 17).value = {
        formula: `IF(M${r}<>"",M${r},${basis}/(1-K${r}))`,
        result: Number(l.unitPrice),
      };
      ws.getCell(r, 18).value = { formula: `ROUND(Q${r}*E${r},2)`, result: Number(l.lineTotal) };
      ws.getCell(r, 19).value = { formula: `${basis}*E${r}`, result: Number(l.lineCost) };
      ws.getCell(r, 4).alignment = { wrapText: true, vertical: 'top' };
      for (const c of [9, 10, 11, 12]) ws.getCell(r, c).numFmt = pct;
      for (const c of [8, 13, 15, 16, 17, 18, 19]) ws.getCell(r, c).numFmt = money;
      ws.getCell(r, 14).numFmt = '0.0000';
      r++;
    }
    // One spare row above the totals, inside the sums, for a line typed in Excel.
    const last = r;
    const t = r + 1;
    const totals: [string, ExcelJS.CellValue, string][] = [
      ['Subtotal', { formula: `SUM(R${FIRST_LINE}:R${last})`, result: Number(o.subtotal) }, money],
      [
        'Project discount',
        { formula: `ROUND(R${t}*$C$7,2)`, result: Number(o.discountAmount) },
        money,
      ],
      ['Net total', { formula: `R${t}-R${t + 1}`, result: Number(o.netTotal) }, money],
      ['Cost', { formula: `SUM(S${FIRST_LINE}:S${last})`, result: Number(o.cost) }, money],
      [
        'Margin',
        {
          formula: `IF(R${t + 2}=0,0,(R${t + 2}-R${t + 3})/R${t + 2})`,
          result: o.marginPct === null ? 0 : Number(o.marginPct) / 100,
        },
        pct,
      ],
    ];
    ws.getCell(t, 1).value = TOTALS_MARK;
    totals.forEach(([label, value, fmt], i) => {
      ws.getCell(t + i, 17).value = label;
      ws.getCell(t + i, 17).font = { bold: true };
      ws.getCell(t + i, 18).value = value;
      ws.getCell(t + i, 18).numFmt = fmt;
      ws.getCell(t + i, 18).font = { bold: label === 'Net total' };
    });
    await protect(ws);
  }
  const rates = wb.addWorksheet(RATES_TAB);
  rates.getRow(1).values = ['Currency', `Rate to ${cur}`];
  rates.getRow(1).font = { bold: true };
  rates.getColumn(1).width = 12;
  rates.getColumn(2).width = 14;
  rates.getRow(2).values = [cur, 1];
  canonRates(src.fxRates)
    .filter(([c]) => c !== cur)
    .slice(0, RATE_ROWS - 1)
    .forEach(([c, rate], i) => {
      rates.getRow(3 + i).values = [c, Number(rate)];
    });
  rates.getColumn(2).numFmt = '0.000000';
  await protect(rates);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------------------------------------------------------------------------
// Reading back
// ---------------------------------------------------------------------------

const value = (ws: ExcelJS.Worksheet, r: number, c: number): Cell => cellValue(ws.getCell(r, c));
/** A number as typed or calculated (no rounding: the comparison rounds to each field's scale). */
const numOf = (v: Cell): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.replace(/,/g, '').trim();
  const pctTyped = /%$/.test(s);
  const x = Number(pctTyped ? s.slice(0, -1) : s);
  if (s === '' || !Number.isFinite(x)) return null;
  return pctTyped ? x / 100 : x;
};
const raw = (v: Cell) =>
  v === null || v === undefined
    ? ''
    : v instanceof Date
      ? v.toISOString().slice(0, 10)
      : String(v).trim();

/** The figures of an ERP costing copy, or null when the workbook is not one. */
export async function readQuoteSheet(buffer: Buffer | ArrayBuffer): Promise<QuoteSheet | null> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as ArrayBuffer);
  const tabs = wb.worksheets.filter((ws) => raw(value(ws, 1, 1)) === SHEET_MARK);
  if (!tabs.length) return null;
  const notes: string[] = [];
  const fxRates: Record<string, string> = {};
  const rates = wb.getWorksheet(RATES_TAB);
  if (rates) {
    const base = /rate to\s+([a-z]{3})/i.exec(raw(value(rates, 1, 2)))?.[1]?.toUpperCase() ?? 'AED';
    for (let r = 2; r <= rates.rowCount; r++) {
      const c = raw(value(rates, r, 1)).toUpperCase();
      const rate = dec(numOf(value(rates, r, 2)), 6);
      if (!c || c === base) continue;
      if (!/^[A-Z]{3}$/.test(c) || rate === null || Number(rate) <= 0) {
        notes.push(`${RATES_TAB} row ${r}: "${c}" has no usable rate; left out`);
        continue;
      }
      fxRates[c] = rate;
    }
  }
  const first = tabs[0]!;
  const options: SheetOption[] = [];
  for (const ws of tabs) {
    const basisText = raw(value(ws, 6, 3)).toLowerCase();
    const priceBasis = basisText.startsWith('ex')
      ? 'ex_works'
      : basisText.startsWith('deliv')
        ? 'delivered'
        : null;
    if (!priceBasis)
      notes.push(
        `${ws.name}: price basis "${raw(value(ws, 6, 3))}" not understood; the quote's stays`,
      );
    const discount = numOf(value(ws, 7, 3));
    const lines: SheetLine[] = [];
    for (let r = FIRST_LINE; r <= ws.rowCount; r++) {
      if (raw(value(ws, r, 1)) === TOTALS_MARK) break;
      const get = (c: number) => value(ws, r, c);
      const model = raw(get(3)) || null;
      const description = raw(get(4));
      const quantity = numOf(get(5));
      if (!model && !description && quantity === null) continue; // an empty row
      const label = (model ?? description).slice(0, 60);
      if (quantity === null || quantity <= 0) {
        notes.push(`${ws.name} row ${r}: "${label}" has no quantity; left out`);
        continue;
      }
      const pctOf = (c: number) => {
        const v = numOf(get(c));
        return v === null ? null : v * 100;
      };
      const costPercent = pctOf(12);
      lines.push({
        id: raw(get(1)) || null,
        section: raw(get(2)) || 'Scope of supply',
        model,
        description: description || model || 'Item',
        quantity: dec(quantity, 4)!,
        uom: raw(get(6)) || 'EA',
        costCurrency: raw(get(7)).toUpperCase() || 'AED',
        unitCost: costPercent !== null ? null : (dec(numOf(get(8)), 6) ?? '0'),
        supplierDiscountPct: dec(pctOf(9), 4) ?? '0',
        shippingPct: dec(pctOf(10), 4) ?? '0',
        marginPct: dec(pctOf(11), 4) ?? '0',
        costPercent: dec(costPercent, 4),
        unitPriceOverride: dec(numOf(get(13)), 4),
      });
    }
    options.push({
      id: raw(value(ws, 5, 1)) || null,
      name: raw(value(ws, 5, 3)) || ws.name,
      tab: ws.name,
      priceBasis,
      discountPct: dec(discount === null ? 0 : discount * 100, 4) ?? '0',
      lines,
    });
  }
  const revision = numOf(value(first, 4, 1));
  return {
    quotationId: raw(value(first, 2, 1)) || null,
    number: raw(value(first, 3, 1)) || null,
    revision: revision === null ? null : Math.round(revision),
    fxRates,
    options,
    notes,
  };
}

// ---------------------------------------------------------------------------
// The quote as a sheet, and a workbook's lines as a sheet, for comparing
// ---------------------------------------------------------------------------

export interface TreeLine {
  id: string;
  model: string | null;
  description: string;
  quantity: string;
  uom: string;
  cost_method: 'manual' | 'percent_of_cogs';
  cost_percent: string | null;
  unit_cost: string;
  cost_currency: string;
  supplier_discount_pct: string;
  shipping_pct: string;
  margin_pct: string;
  unit_price_override: string | null;
  source_ref: number | null;
  product_id: string | null;
  client_reference: string | null;
  print_mode: 'show' | 'hidden';
  line_type: LineInput['lineType'];
}
export interface TreeOption {
  id: string;
  name: string;
  description: string | null;
  price_basis: 'delivered' | 'ex_works';
  discount_pct: string;
  discount_label: string | null;
  net_total: string;
  sections: {
    title: string;
    description: string | null;
    price_display: string;
    lines: TreeLine[];
  }[];
}

const lineOf = (section: string, l: TreeLine): SheetLine => ({
  id: l.id,
  section,
  model: l.model,
  description: l.description,
  quantity: l.quantity,
  uom: l.uom,
  costCurrency: l.cost_currency,
  unitCost: l.cost_method === 'percent_of_cogs' ? null : l.unit_cost,
  supplierDiscountPct: l.supplier_discount_pct,
  shippingPct: l.shipping_pct,
  marginPct: l.margin_pct,
  costPercent: l.cost_method === 'percent_of_cogs' ? (l.cost_percent ?? '0') : null,
  unitPriceOverride: l.unit_price_override,
});

/** The quote's options and lines in the sheet's terms. */
export function sheetFromTree(
  q: { id: string; number: string; revision: number; fx_rates: Record<string, string> },
  tree: TreeOption[],
): QuoteSheet {
  return {
    quotationId: q.id,
    number: q.number,
    revision: q.revision,
    fxRates: { ...q.fx_rates },
    options: tree.map((o) => ({
      id: o.id,
      name: o.name,
      tab: o.name,
      priceBasis: o.price_basis,
      discountPct: o.discount_pct,
      lines: o.sections.flatMap((s) => s.lines.map((l) => lineOf(s.title, l))),
    })),
    notes: [],
  };
}

/**
 * What an old SHASHAT workbook would make of the quote (the import the ERP
 * has always used), in the sheet's terms. Its options follow the quote's
 * options in order; its lines carry the id of the quote line read from the
 * same row of the workbook.
 */
export function sheetFromImport(
  q: { id: string; number: string; revision: number; fx_rates: Record<string, string> },
  tree: TreeOption[],
  imp: ImportedQuote,
): QuoteSheet {
  return {
    quotationId: q.id,
    number: q.number,
    revision: q.revision,
    fxRates: { ...q.fx_rates, ...imp.fxRates },
    options: imp.options.map((o: OptionInput, k) => {
      const current = tree[imp.optionIndex?.[k] ?? k];
      const byRow = new Map(
        (current?.sections ?? [])
          .flatMap((s) => s.lines)
          .filter((l) => l.source_ref !== null)
          .map((l) => [l.source_ref!, l.id]),
      );
      return {
        id: current?.id ?? null,
        name: o.name,
        tab: o.sourceTab ?? o.name,
        priceBasis: o.priceBasis ?? current?.price_basis ?? 'delivered',
        discountPct: o.discountPct ?? '0',
        lines: o.sections.flatMap((s: SectionInput) =>
          s.lines.map((l) => ({
            id:
              l.sourceRef !== null && l.sourceRef !== undefined
                ? (byRow.get(l.sourceRef) ?? null)
                : null,
            section: s.title,
            model: l.model ?? null,
            description: l.description,
            quantity: l.quantity,
            uom: l.uom ?? 'EA',
            costCurrency: l.costCurrency ?? 'AED',
            unitCost: l.costMethod === 'percent_of_cogs' ? null : (l.unitCost ?? '0'),
            supplierDiscountPct: l.supplierDiscountPct ?? '0',
            shippingPct: l.shippingPct ?? '0',
            marginPct: l.marginPct ?? '0',
            costPercent: l.costMethod === 'percent_of_cogs' ? (l.costPercent ?? '0') : null,
            unitPriceOverride: l.unitPriceOverride ?? null,
          })),
        ),
      };
    }),
    notes: imp.notes,
  };
}

// ---------------------------------------------------------------------------
// Comparing
// ---------------------------------------------------------------------------

export interface FieldChange {
  field: string;
  label: string;
  before: string | null;
  after: string | null;
}
export interface LineDiff {
  kind: 'added' | 'removed' | 'changed';
  id: string | null;
  model: string | null;
  description: string;
  changes: FieldChange[];
}
export interface OptionDiff {
  id: string;
  name: string;
  /** The sheet's tab, or null when the sheet has none for this option (it stays as it is). */
  tab: string | null;
  header: FieldChange[];
  lines: LineDiff[];
  before_net: string;
  /** What the option comes to after the import, as the ERP prices it. */
  after_net: string | null;
  error: string | null;
}
export interface SheetDiff {
  changed: boolean;
  rates: FieldChange[];
  options: OptionDiff[];
  notes: string[];
}
/** How each option and line of the quote pairs with the sheet: what an import applies. */
export interface ImportPlan {
  fxRates: Record<string, string>;
  options: {
    id: string;
    sheet: SheetOption | null;
    lines: { line: SheetLine; id: string | null }[];
  }[];
}

const LINE_FIELDS: [keyof ReturnType<typeof canonLine>, string][] = [
  ['section', 'Section'],
  ['model', 'Model'],
  ['description', 'Description'],
  ['quantity', 'Quantity'],
  ['uom', 'Unit'],
  ['costCurrency', 'Cost currency'],
  ['unitCost', 'Unit cost'],
  ['supplierDiscountPct', 'Supplier discount %'],
  ['shippingPct', 'Shipping %'],
  ['marginPct', 'Margin %'],
  ['costPercent', 'Cost % of option cost'],
  ['unitPriceOverride', 'Price override'],
];

const sameText = (a: string, b: string) => flat(a).toLowerCase() === flat(b).toLowerCase();

/** Compare the quote with a sheet: what an import would change, and how it pairs them. */
export function diffSheets(
  current: QuoteSheet,
  sheet: QuoteSheet,
  ctx: { currency: string; vatRate: string },
  currentNets: Map<string, string>,
): { diff: SheetDiff; plan: ImportPlan } {
  const notes = [...sheet.notes];
  const fxRates = { ...current.fxRates };
  const rates: FieldChange[] = [];
  for (const [c, r] of Object.entries(sheet.fxRates)) {
    const before = dec(current.fxRates[c], 6);
    if (before !== dec(r, 6))
      rates.push({ field: c, label: `Rate ${c} to ${ctx.currency}`, before, after: dec(r, 6) });
    fxRates[c] = r;
  }
  const usedSheet = new Set<SheetOption>();
  const pick = (o: SheetOption) => {
    const s =
      sheet.options.find((x) => !usedSheet.has(x) && x.id && x.id === o.id) ??
      sheet.options.find((x) => !usedSheet.has(x) && sameText(x.name, o.name));
    if (s) usedSheet.add(s);
    return s ?? null;
  };
  const pairs = current.options.map((o) => ({ o, s: pick(o) }));
  for (const s of sheet.options)
    if (!usedSheet.has(s))
      notes.push(`Tab "${s.tab}" is not an option of this quote: it is not imported`);
  const options: OptionDiff[] = [];
  const plan: ImportPlan = { fxRates, options: [] };
  for (const { o, s } of pairs) {
    const before = currentNets.get(o.id!) ?? '0';
    if (!s) {
      options.push({
        id: o.id!,
        name: o.name,
        tab: null,
        header: [],
        lines: [],
        before_net: before,
        after_net: before,
        error: null,
      });
      plan.options.push({ id: o.id!, sheet: null, lines: [] });
      continue;
    }
    const header: FieldChange[] = [];
    if (flat(s.name) && flat(s.name) !== flat(o.name))
      header.push({ field: 'name', label: 'Option name', before: o.name, after: s.name });
    if (s.priceBasis && s.priceBasis !== o.priceBasis)
      header.push({
        field: 'priceBasis',
        label: 'Price basis',
        before: BASIS_LABEL[o.priceBasis ?? 'delivered'],
        after: BASIS_LABEL[s.priceBasis],
      });
    if (dec(s.discountPct, 4) !== dec(o.discountPct, 4))
      header.push({
        field: 'discountPct',
        label: 'Project discount %',
        before: dec(o.discountPct, 4),
        after: dec(s.discountPct, 4),
      });
    // Lines pair by the ERP's id, then by the same model and description.
    const left = new Map(o.lines.map((l) => [l.id!, l]));
    const paired: { line: SheetLine; id: string | null }[] = s.lines.map((line) => {
      const id = line.id && left.has(line.id) ? line.id : null;
      if (id) left.delete(id);
      return { line, id };
    });
    for (const p of paired) {
      if (p.id) continue;
      const c = canonLine(p.line);
      const match = [...left.values()].find((l) => {
        const k = canonLine(l);
        return k.model === c.model && sameText(k.description, c.description);
      });
      if (match) {
        p.id = match.id;
        left.delete(match.id!);
      }
    }
    const byId = new Map(o.lines.map((l) => [l.id!, l]));
    const lines: LineDiff[] = [];
    for (const p of paired) {
      const after = canonLine(p.line);
      if (!p.id) {
        lines.push({
          kind: 'added',
          id: null,
          model: p.line.model,
          description: p.line.description,
          changes: LINE_FIELDS.filter(([f]) => after[f] !== null).map(([f, label]) => ({
            field: f,
            label,
            before: null,
            after: after[f],
          })),
        });
        continue;
      }
      const was = byId.get(p.id)!;
      const beforeC = canonLine(was);
      const changes = LINE_FIELDS.filter(([f]) => beforeC[f] !== after[f]).map(([f, label]) => ({
        field: f,
        label,
        before: beforeC[f],
        after: after[f],
      }));
      if (changes.length)
        lines.push({
          kind: 'changed',
          id: p.id,
          model: was.model,
          description: was.description,
          changes,
        });
    }
    for (const l of left.values())
      lines.push({
        kind: 'removed',
        id: l.id,
        model: l.model,
        description: l.description,
        changes: [],
      });
    let afterNet: string | null = null;
    let error: string | null = null;
    try {
      afterNet = paired.length
        ? costOption(
            {
              priceBasis: s.priceBasis ?? o.priceBasis ?? 'delivered',
              discountPct: s.discountPct,
              lines: paired.map(({ line }) => ({
                quantity: line.quantity,
                costMethod: line.costPercent !== null ? 'percent_of_cogs' : 'manual',
                unitCost: line.unitCost ?? '0',
                costCurrency: line.costPercent !== null ? ctx.currency : line.costCurrency,
                costPercent: line.costPercent,
                supplierDiscountPct: line.supplierDiscountPct,
                shippingPct: line.shippingPct,
                marginPct: line.marginPct,
                unitPriceOverride: line.unitPriceOverride,
              })),
            },
            { currency: ctx.currency, fxRates, vatRate: ctx.vatRate },
          ).netTotal
        : null;
      if (!paired.length) error = 'The sheet has no lines for this option';
    } catch (e) {
      if (!(e instanceof CostingError)) throw e;
      error = e.message;
    }
    options.push({
      id: o.id!,
      name: o.name,
      tab: s.tab,
      header,
      lines,
      before_net: before,
      after_net: afterNet,
      error,
    });
    plan.options.push({ id: o.id!, sheet: s, lines: paired });
  }
  const changed =
    rates.length > 0 || options.some((o) => o.header.length > 0 || o.lines.length > 0);
  return { diff: { changed, rates, options, notes }, plan };
}

/**
 * The quote's options after an import: options the sheet has follow it
 * (its lines in its order, grouped by its section names); the others stay as
 * they are. `ids` maps the compared quote's option and line ids to those of
 * the quote being changed (a new revision has new ids).
 */
export function planToOptions(
  plan: ImportPlan,
  tree: TreeOption[],
  ids: Map<string, string> = new Map(),
): OptionInput[] {
  const id = (x: string | null) => (x ? (ids.get(x) ?? x) : null);
  const keep = (o: TreeOption): OptionInput => ({
    id: o.id,
    name: o.name,
    description: o.description,
    priceBasis: o.price_basis,
    discountPct: o.discount_pct,
    discountLabel: o.discount_label,
    sections: o.sections.map((s) => ({
      title: s.title,
      description: s.description,
      priceDisplay: s.price_display as SectionInput['priceDisplay'],
      lines: s.lines.map((l) => treeLineInput(l)),
    })),
  });
  return tree.map((o) => {
    const p = plan.options.find((x) => id(x.id) === o.id);
    if (!p?.sheet) return keep(o);
    const sheet = p.sheet;
    const treeLines = new Map(o.sections.flatMap((s) => s.lines).map((l) => [l.id, l]));
    const sections: SectionInput[] = [];
    for (const { line, id: lineId } of p.lines) {
      const title = flat(line.section) || 'Scope of supply';
      let section = sections.find((s) => sameText(s.title, title));
      if (!section) {
        const was = o.sections.find((s) => sameText(s.title, title));
        section = {
          title: was?.title ?? title,
          description: was?.description ?? null,
          priceDisplay: (was?.price_display as SectionInput['priceDisplay']) ?? 'itemized',
          lines: [],
        };
        sections.push(section);
      }
      const was = lineId ? treeLines.get(id(lineId)!) : undefined;
      section.lines.push(sheetLineInput(line, was));
    }
    return {
      id: o.id,
      name: flat(sheet.name) || o.name,
      description: o.description,
      priceBasis: sheet.priceBasis ?? o.price_basis,
      discountPct: dec(sheet.discountPct, 4) ?? '0',
      discountLabel: o.discount_label,
      sections,
    };
  });
}

function treeLineInput(l: TreeLine): LineInput {
  return {
    id: l.id,
    productId: l.product_id,
    model: l.model,
    description: l.description,
    clientReference: l.client_reference,
    quantity: l.quantity,
    uom: l.uom,
    printMode: l.print_mode,
    costMethod: l.cost_method,
    costPercent: l.cost_percent,
    unitCost: l.unit_cost,
    costCurrency: l.cost_currency,
    supplierDiscountPct: l.supplier_discount_pct,
    shippingPct: l.shipping_pct,
    marginPct: l.margin_pct,
    unitPriceOverride: l.unit_price_override,
    lineType: l.line_type,
  };
}

/** A sheet row as a quote line; fields the sheet did not change keep the ERP's wording. */
function sheetLineInput(line: SheetLine, was: TreeLine | undefined): LineInput {
  const c = canonLine(line);
  const w = was ? canonLine(lineOf('', was)) : null;
  const percent = c.costPercent !== null;
  return {
    ...(was
      ? { id: was.id, productId: was.product_id, clientReference: was.client_reference }
      : {}),
    model: w && w.model === c.model ? was!.model : c.model,
    description:
      w && w.description === c.description ? was!.description : line.description.trim() || 'Item',
    quantity: c.quantity,
    uom: c.uom,
    printMode: was?.print_mode ?? 'show',
    costMethod: percent ? 'percent_of_cogs' : 'manual',
    costPercent: c.costPercent,
    unitCost: percent ? (was?.unit_cost ?? '0') : c.unitCost!,
    costCurrency: percent ? (was?.cost_currency ?? 'AED') : c.costCurrency,
    supplierDiscountPct: c.supplierDiscountPct,
    shippingPct: c.shippingPct,
    marginPct: c.marginPct,
    unitPriceOverride: c.unitPriceOverride,
    ...(was ? { lineType: was.line_type } : {}),
  };
}
