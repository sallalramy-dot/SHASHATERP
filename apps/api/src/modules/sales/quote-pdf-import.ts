import Decimal from 'decimal.js';
import type { LineInput, SectionInput } from './quotations.service';

/**
 * Reads the item table of a SHASHAT quote PDF, as `pdftotext -table` gives
 * it, into sections and lines: item number, model, description (every line
 * of it), quantity, and the prices the PDF prints. SHASHAT's quotes print a
 * price once per group of items (a merged cell), so a price belongs to the
 * item whose rows it sits beside and the rest of the group shows none.
 *
 * Used for quotes carried over from before the ERP that have no costing
 * workbook to take their lines from.
 */

export interface PdfItem {
  no: number;
  model: string | null;
  description: string[];
  quantity: Decimal;
  price: Decimal | null;
}
export interface PdfSection {
  title: string;
  items: PdfItem[];
}
export interface PdfQuote {
  sections: PdfSection[];
  currency: 'AED' | 'USD';
  /** Sum of the prices printed against items (before any discount). */
  itemsTotal: Decimal;
}

interface Seg {
  start: number;
  text: string;
}

/** A line split into its columns: runs of text separated by two spaces or more. */
function segments(line: string): Seg[] {
  const out: Seg[] = [];
  const rx = /\S+(?: \S+)*/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(line))) out.push({ start: m.index, text: m[0] });
  // "AED     270,598.81": the currency and its amount are one value.
  for (let i = 0; i < out.length - 1; i++)
    if (/^(AED|USD|US\$)$/.test(out[i]!.text) && /^[\d,]+(\.\d+)?$/.test(out[i + 1]!.text)) {
      out[i] = { start: out[i]!.start, text: `${out[i]!.text} ${out[i + 1]!.text}` };
      out.splice(i + 1, 1);
    }
  return out;
}

const PRICE = /^(AED|USD|US\$)\s*([\d,]+(?:\.\d+)?)$/;
const NUMBER = /^\d+(?:\.\d+)?$/;
const END =
  /^\s*(Sub\s*-?\s*Total|Total\b|VAT\b|Note\b|Discount\b|Special Project Discount|Payment\b|Terms\b)/i;

const mode = (xs: number[]) => {
  const c = new Map<number, number>();
  for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null;
};
const near = (a: number, b: number | null, slack = 4) => b !== null && Math.abs(a - b) <= slack;

export function parseQuotePdf(text: string): PdfQuote | null {
  const lines = text.replace(/\r/g, '').split('\n');
  const head = lines.findIndex((l) => /^\s*No\.?\s+Model\b/i.test(l) && /Description/i.test(l));
  if (head < 0) return null;
  // The table ends at the totals block (or a note under it).
  let end = lines.length;
  for (let i = head + 1; i < lines.length; i++) {
    const segs = segments(lines[i]!);
    const words = segs.filter((s) => !PRICE.test(s.text));
    if (words.length && END.test(words[0]!.text) && !/^\d/.test(segs[0]!.text)) {
      end = i;
      break;
    }
    if (words.some((s) => /^Total(\s+Amount)?\s*(After Discount)?\s*:?$/i.test(s.text))) {
      end = i;
      break;
    }
  }
  // A row whose number, model and description ran together ("3 Screen LED …"):
  // the number, the first word as the model, the rest as the description.
  const body = lines.slice(head + 1, end).map((l) => {
    const segs = segments(l);
    const m =
      segs[0] && segs[0].start < 10 ? /^(\d{1,3}) (\S+)(?: (.+))?$/.exec(segs[0].text) : null;
    if (!m) return segs;
    const s0 = segs[0]!.start;
    const split: Seg[] = [
      { start: s0, text: m[1]! },
      { start: s0 + m[1]!.length + 1, text: m[2]! },
    ];
    if (m[3]) split.push({ start: -1, text: m[3] });
    return [...split, ...segs.slice(1)];
  });

  // Item rows: an item number, then the model, then the description.
  const isItem = (segs: Seg[]) =>
    segs.length >= 2 && /^\d{1,3}$/.test(segs[0]!.text) && segs[0]!.start < 10;
  const rows = body.filter(isItem);
  if (!rows.length) return null;
  const descCol = mode(
    rows.filter((r) => r.length > 2 && r[2]!.start >= 0).map((r) => r[2]!.start),
  );
  const qtyCol = mode(
    rows
      .map((r) => r.filter((s) => NUMBER.test(s.text) && s.start > (descCol ?? 0) + 20).pop())
      .filter((s): s is Seg => !!s)
      .map((s) => s.start),
  );

  let currency: 'AED' | 'USD' = 'AED';
  const sections: PdfSection[] = [];
  let section: PdfSection | null = null;
  let item: PdfItem | null = null;
  const preface: string[] = [];
  // Where each price was printed: beside which item, and on its own row or not.
  const prices: { item: PdfItem | null; value: Decimal; onRow: boolean }[] = [];
  const takePrice = (segs: Seg[], onRow = false) => {
    for (const s of segs) {
      const m = PRICE.exec(s.text);
      if (!m) continue;
      if (/USD|US\$/.test(m[1]!)) currency = 'USD';
      prices.push({ item, value: new Decimal(m[2]!.replace(/,/g, '')), onRow });
    }
  };
  for (const segs of body) {
    if (!segs.length) continue;
    const words = segs.filter((s) => !PRICE.test(s.text));
    if (isItem(segs)) {
      const no = Number(segs[0]!.text);
      const rest = words.slice(1);
      // The model sits in its column; a row whose model ran into the description has none.
      const qtySeg = [...rest]
        .reverse()
        .find(
          (s) => NUMBER.test(s.text) && (near(s.start, qtyCol, 8) || s.start > (descCol ?? 0) + 40),
        );
      const cells = rest.filter((s) => s !== qtySeg);
      let model: string | null = null;
      let desc: Seg[] = cells;
      if (cells[0] && cells[0].start >= 0 && (descCol === null || cells[0].start < descCol - 1)) {
        model = cells[0].text;
        desc = cells.slice(1);
      }
      if (!section) {
        section = { title: 'Scope of supply', items: [] };
        sections.push(section);
      }
      item = {
        no,
        model,
        description: [...preface.splice(0), desc.map((s) => s.text).join(' ')].filter(Boolean),
        quantity: qtySeg ? new Decimal(qtySeg.text) : new Decimal(0),
        price: null,
      };
      // A price printed above the first row (a tall merged cell) is this item's.
      for (const p of prices) if (!p.item) p.item = item;
      section.items.push(item);
      takePrice(segs, true);
      continue;
    }
    // A lone number in the quantity column is the quantity of the item it sits by.
    const lone =
      words.length === 1 && NUMBER.test(words[0]!.text) && near(words[0]!.start, qtyCol, 8);
    if (lone) {
      if (item && item.quantity.lte(0)) item.quantity = new Decimal(words[0]!.text);
      takePrice(segs);
      continue;
    }
    const text = words
      .filter((s) => !(NUMBER.test(s.text) && near(s.start, qtyCol, 8)))
      .map((s) => s.text)
      .join(' ');
    // A heading is a short title; spec text that only sits off the column is description.
    const heading = text.length <= 70 && !/:(\s|$)/.test(text) && !/^[-\u2022•]/.test(text);
    const aligned = (words.length > 0 && near(words[0]!.start, descCol, 4)) || !heading;
    if (aligned) {
      // More of the description: of the item above, or of the next one before the first.
      if (item) item.description.push(text);
      else preface.push(text);
    } else if (text) {
      // A centred line: a heading. Before the first item it describes the
      // configuration that item belongs to; between items it starts a group.
      if (!sections.length && !section) {
        section = { title: text.slice(0, 200), items: [] };
        sections.push(section);
      } else if (!item) preface.push(text);
      else {
        section = { title: text.slice(0, 200), items: [] };
        sections.push(section);
        item = null;
      }
    }
    takePrice(segs);
  }
  // SHASHAT prints one price per group of items, centred on the group: a
  // price on an item's own row is that item's; one printed between rows is
  // the group's, given to its first item (the one after the last priced item
  // of the section); a section with one price is one group.
  for (const sec of sections) {
    const own = prices.filter((p) => p.item && sec.items.includes(p.item));
    if (!own.length) continue;
    let last = -1;
    for (const p of own) {
      const at = sec.items.indexOf(p.item!);
      const to = own.length === 1 ? 0 : p.onRow ? at : Math.min(last + 1, at);
      const it = sec.items[to]!;
      it.price = (it.price ?? new Decimal(0)).plus(p.value);
      last = Math.max(last, to);
    }
  }
  const all = sections.flatMap((s) => s.items);
  for (const it of all) if (it.quantity.lte(0)) it.quantity = new Decimal(1);
  const kept = sections.filter((s) => s.items.length);
  if (!kept.length) return null;
  return {
    sections: kept,
    currency,
    itemsTotal: all.reduce((a, i) => a.plus(i.price ?? 0), new Decimal(0)),
  };
}

/**
 * The quote option the PDF's items become: priced as the PDF prints them
 * (an item priced with its group shows none), or, when the PDF's prices
 * can't stand for what was quoted, unpriced with the quoted price on a line
 * of its own and the section shown as one lump sum.
 */
export function pdfToSections(pdf: PdfQuote, priced: boolean, quoted: Decimal): SectionInput[] {
  const line = (it: PdfItem): LineInput => ({
    model: it.model ? it.model.slice(0, 200) : null,
    description: it.description.join('\n').slice(0, 3000) || it.model || 'Item',
    quantity: it.quantity.toString(),
    uom: 'EA',
    costMethod: 'manual',
    unitCost: '0',
    costCurrency: 'AED',
    supplierDiscountPct: '0',
    shippingPct: '0',
    marginPct: '0',
    unitPriceOverride:
      priced && it.price ? it.price.div(it.quantity).toDecimalPlaces(4).toString() : '0',
    sourceRef: it.no,
  });
  const sections: SectionInput[] = pdf.sections.map((s) => ({
    title: s.title,
    priceDisplay:
      priced && s.items.every((i) => i.price && i.price.gt(0)) ? 'itemized' : 'lump_sum',
    lines: s.items.map(line),
  }));
  if (!priced) {
    sections[sections.length - 1]!.lines.push({
      model: null,
      description: 'Price as quoted',
      quantity: '1',
      uom: 'LOT',
      costMethod: 'manual',
      unitCost: '0',
      costCurrency: 'AED',
      supplierDiscountPct: '0',
      shippingPct: '0',
      marginPct: '0',
      unitPriceOverride: quoted.toFixed(2),
      sourceRef: null,
    });
  }
  return sections;
}
