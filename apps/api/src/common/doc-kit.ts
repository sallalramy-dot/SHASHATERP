import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';

/**
 * Shared look of every printed SHASHAT document ("Signature" design, chosen
 * by Rami on 2026-12-05): Inter type, navy and orange brand colours, the LED
 * pixel motif from the logo, a navy title band on the first page, a slim
 * running header on later pages and one footer with the company, TRN and
 * page number.
 *
 * Pages have no PDFKit margins: every block checks the space it needs with
 * ensure() and continues on a new page with the running header, so PDFKit
 * never adds a page on its own (and never a blank trailing page).
 */

export const C = {
  navy: '#13294B',
  navyDeep: '#0B1A33',
  orange: '#C3512F',
  orangeLight: '#E8875F',
  ink: '#1C2430',
  grey: '#5D6B82',
  soft: '#98A2B3',
  line: '#E4E7EC',
  ground: '#F4F6F9',
  bandText: '#C9D3E3',
  bandLabel: '#8FA0BC',
  white: '#FFFFFF',
  red: '#B42318',
};

/** Page side margin and the bottom limit for content. */
export const M = 48;
export const BOTTOM = 54;

const ASSETS = join(__dirname, '..', '..', 'assets');
const read = (p: string) => (existsSync(p) ? readFileSync(p) : null);
const FONT_FILES: Record<FontKey, [string, string]> = {
  L: ['Inter-Light.otf', 'Helvetica'],
  R: ['Inter-Regular.otf', 'Helvetica'],
  M: ['Inter-Medium.otf', 'Helvetica'],
  SB: ['Inter-SemiBold.otf', 'Helvetica-Bold'],
  B: ['Inter-Bold.otf', 'Helvetica-Bold'],
  D: ['InterDisplay-Bold.otf', 'Helvetica-Bold'],
  AR: ['IBMPlexSansArabic-Regular.ttf', 'Helvetica'],
  ARB: ['IBMPlexSansArabic-Bold.ttf', 'Helvetica-Bold'],
};
export type FontKey = 'L' | 'R' | 'M' | 'SB' | 'B' | 'D' | 'AR' | 'ARB';
const FONTS = Object.fromEntries(
  Object.entries(FONT_FILES).map(([k, [file]]) => [k, read(join(ASSETS, 'fonts', file))]),
) as Record<FontKey, Buffer | null>;
const LOGO_DARK = read(join(ASSETS, 'brand', 'shashat-logo-dark.png'));
const LOGO_WHITE = read(join(ASSETS, 'brand', 'shashat-logo-white.png'));
const LOGO_RATIO = 1200 / 313;
/** Arabic can only be drawn with the Arabic font; without it Arabic labels are left out. */
export const HAS_ARABIC = !!FONTS.AR && !!FONTS.ARB;

export interface Kit {
  doc: PDFKit.PDFDocument;
  done: Promise<Buffer>;
}

export function createDoc(title: string, author: string): Kit {
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: 0, bottom: 0, left: 0, right: 0 },
    bufferPages: true,
    info: { Title: title, Author: author },
  });
  for (const k of Object.keys(FONT_FILES) as FontKey[]) {
    const data = FONTS[k];
    doc.registerFont(k, data ?? FONT_FILES[k][1]);
  }
  doc.font('R');
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  return { doc, done };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export const money = (v: string | number) =>
  Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const unitPrice = (v: string | number) =>
  Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
export const qty = (v: string | number) =>
  Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 4 });
export const pct = (v: string | number) =>
  `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
/** A date column (YYYY-MM-DD) or a timestamp (shown in Dubai time). */
export const day = (v: string | Date) => {
  const d = v instanceof Date ? v : new Date(`${v.slice(0, 10)}T00:00:00Z`);
  return d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: v instanceof Date ? 'Asia/Dubai' : 'UTC',
  });
};

type Address = Record<string, unknown>;
const s = (a: Address, k: string) => (typeof a[k] === 'string' && a[k] ? (a[k] as string) : null);
/** Street lines, P.O. Box and "City, Emirate, Country". */
export function addressLines(a: Address): string[] {
  const city = [s(a, 'city'), s(a, 'emirate'), s(a, 'country')].filter(Boolean).join(', ');
  return [
    s(a, 'line1'),
    s(a, 'line2'),
    s(a, 'poBox') && `P.O. Box ${s(a, 'poBox')}`,
    city || null,
  ].filter((x): x is string => !!x);
}
export const addressText = (a: Address) => addressLines(a).join(', ');
/** Telephone, email and website of the company address, as one line. */
export function contactLine(a: Address) {
  return [s(a, 'phone'), s(a, 'email'), s(a, 'website')].filter(Boolean).join('  ·  ');
}

// ---------------------------------------------------------------------------
// Brand elements
// ---------------------------------------------------------------------------

export function logo(doc: PDFKit.PDFDocument, x: number, y: number, h: number, white = false) {
  const img = white ? LOGO_WHITE : LOGO_DARK;
  if (img) doc.image(img, x, y, { height: h, width: h * LOGO_RATIO });
  else
    doc
      .font('D')
      .fontSize(h * 0.7)
      .fillColor(white ? C.white : C.navy)
      .text('SHASHAT', x, y + h * 0.1, { lineBreak: false });
}

/** The LED pixel field: orange squares fading out, always the same pattern. */
export function pixels(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  cols: number,
  rows: number,
  size: number,
  gap: number,
  fade: 'left' | 'right' | 'down' = 'right',
  strength = 1,
) {
  let seed = 7;
  const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const t = fade === 'right' ? c / cols : fade === 'left' ? 1 - c / cols : r / rows;
      const o = Math.max(0, 1 - t * 1.15) * (0.35 + rnd() * 0.65) * strength;
      const colour = rnd() > 0.6 ? C.orangeLight : C.orange;
      if (o < 0.06) continue;
      doc
        .rect(x + c * (size + gap), y + r * (size + gap), size, size)
        .fillOpacity(o)
        .fill(colour);
    }
  }
  doc.fillOpacity(1);
}

/** Small orange square and spaced capitals, e.g. "01  SUMMARY". */
export function kicker(
  doc: PDFKit.PDFDocument,
  text: string,
  x: number,
  y: number,
  colour = C.orange,
) {
  doc.rect(x, y + 2, 7, 7).fill(colour);
  doc
    .font('SB')
    .fontSize(7.5)
    .fillColor(colour)
    .text(text.toUpperCase(), x + 13, y + 1, { characterSpacing: 1.5, lineBreak: false });
}

/**
 * Short Arabic text, right-aligned at xRight. PDFKit shapes the letters but
 * does not order words right to left, so each word is placed separately.
 */
export function arabic(
  doc: PDFKit.PDFDocument,
  text: string,
  xRight: number,
  y: number,
  size: number,
  colour: string,
  bold = false,
) {
  if (!HAS_ARABIC) return;
  doc
    .font(bold ? 'ARB' : 'AR')
    .fontSize(size)
    .fillColor(colour);
  const space = doc.widthOfString(' ');
  let x = xRight;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    x -= doc.widthOfString(word);
    doc.text(word, x, y, { lineBreak: false });
    x -= space;
  }
}

// ---------------------------------------------------------------------------
// Page furniture
// ---------------------------------------------------------------------------

export interface Running {
  /** Shown at the top right of every later page, e.g. "SHA-QT-26-735 · Project". */
  ref: string;
}

/** Slim header of every page after the first. Returns where content starts. */
export function runningHeader(doc: PDFKit.PDFDocument, r: Running) {
  const W = doc.page.width;
  logo(doc, M, 28, 19);
  doc
    .font('M')
    .fontSize(7.5)
    .fillColor(C.grey)
    .text(r.ref, M + 140, 34, { width: W - 2 * M - 140, align: 'right', lineBreak: false });
  doc
    .moveTo(M, 60)
    .lineTo(W - M, 60)
    .lineWidth(0.6)
    .strokeColor(C.line)
    .stroke();
  return 80;
}

/** Start a new page with the running header and put the cursor below it. */
export function newPage(doc: PDFKit.PDFDocument, r: Running) {
  doc.addPage();
  doc.y = runningHeader(doc, r);
}

/** Make sure `h` points fit above the bottom limit; otherwise continue on a new page. */
export function ensure(doc: PDFKit.PDFDocument, h: number, r: Running) {
  if (doc.y + h > doc.page.height - BOTTOM) newPage(doc, r);
}

/**
 * Navy title band of a business document's first page: white logo, the LED
 * pixels, the title (and Arabic title), number and date. Returns the y below.
 */
export function titleBand(
  doc: PDFKit.PDFDocument,
  o: { title: string; titleAr?: string; number: string; facts: [string, string][] },
) {
  const W = doc.page.width;
  const H = 128;
  doc.rect(0, 0, W, H).fill(C.navy);
  pixels(doc, W - 268, 0, 22, 11, 8, 3.4, 'left', 0.32);
  doc.rect(0, H, W, 3).fill(C.orange);
  logo(doc, M, 36, 30, true);
  doc
    .font('D')
    .fontSize(22)
    .fillColor(C.white)
    .text(o.title, M + 200, 32, { width: W - 2 * M - 200, align: 'right', lineBreak: false });
  if (o.titleAr) arabic(doc, o.titleAr, W - M, 60, 12, C.orangeLight, true);
  // Number and facts as label / value pairs along the bottom of the band.
  const facts: [string, string][] = [['Number', o.number], ...o.facts];
  let x = M;
  for (const [k, v] of facts) {
    doc.font('M').fontSize(6.5).fillColor(C.bandLabel);
    const w = Math.max(
      doc.widthOfString(k.toUpperCase(), { characterSpacing: 1 }),
      doc.font('SB').fontSize(9.5).widthOfString(v),
    );
    doc
      .font('M')
      .fontSize(6.5)
      .fillColor(C.bandLabel)
      .text(k.toUpperCase(), x, 88, { characterSpacing: 1, lineBreak: false });
    doc.font('SB').fontSize(9.5).fillColor(C.white).text(v, x, 99, { lineBreak: false });
    x += w + 26;
  }
  return H + 22;
}

export interface Card {
  label: string;
  /** First line is printed bold. */
  lines?: string[];
  /** Label / value rows; empty values are left out. */
  rows?: [string, string | null | undefined][];
}

/** Two grey cards side by side (party on the left, facts on the right). */
export function cards(doc: PDFKit.PDFDocument, y: number, cs: Card[]) {
  const W = doc.page.width;
  const gap = 12;
  const w = (W - 2 * M - gap * (cs.length - 1)) / cs.length;
  const pad = 14;
  const inner = w - 2 * pad;
  const lw = Math.min(92, inner * 0.44);
  const draw = (c: Card, x: number, dry: boolean) => {
    let yy = y + pad;
    doc.font('SB').fontSize(7).fillColor(C.orange);
    if (!dry)
      doc.text(c.label.toUpperCase(), x + pad, yy, { characterSpacing: 1.2, lineBreak: false });
    yy += 14;
    (c.lines ?? []).forEach((l, i) => {
      doc
        .font(i === 0 ? 'SB' : 'R')
        .fontSize(i === 0 ? 10 : 8.5)
        .fillColor(i === 0 ? C.ink : C.grey);
      const h = doc.heightOfString(l, { width: inner });
      if (!dry) doc.text(l, x + pad, yy, { width: inner });
      yy += h + (i === 0 ? 3 : 1.5);
    });
    for (const [k, v] of c.rows ?? []) {
      if (!v) continue;
      doc.font('M').fontSize(8.5);
      const h = Math.max(
        doc.heightOfString(v, { width: inner - lw }),
        doc.font('R').heightOfString(k, { width: lw - 4 }),
      );
      if (!dry) {
        doc
          .fillColor(C.grey)
          .font('R')
          .text(k, x + pad, yy, { width: lw - 4 });
        doc
          .fillColor(C.ink)
          .font('M')
          .text(v, x + pad + lw, yy, { width: inner - lw });
      }
      yy += h + 4;
    }
    return yy + pad - 4;
  };
  const h = Math.max(...cs.map((c, i) => draw(c, M + i * (w + gap), true))) - y;
  cs.forEach((c, i) => {
    const x = M + i * (w + gap);
    doc.rect(x, y, w, h).fill(C.ground);
    doc.rect(x, y, 3, h).fill(i === 0 ? C.orange : C.navy);
    draw(c, x, false);
  });
  doc.y = y + h + 18;
  return doc.y;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export interface Column {
  key: string;
  title: string;
  w: number;
  align?: 'left' | 'right' | 'center';
}
export interface Row {
  cells: Record<string, string>;
  /** section: grey band with orange number and navy title; line: a plain row. */
  kind?: 'section' | 'line';
  /** Grey text under the description (section description). */
  sub?: string | null;
}

/**
 * The navy-headed table. Sections keep at least one line with them across a
 * page break; the header is repeated on each new page.
 */
export function table(
  doc: PDFKit.PDFDocument,
  cols: Column[],
  rows: Row[],
  r: Running,
  opts: { descKey?: string; size?: number } = {},
) {
  const W = doc.page.width;
  const width = W - 2 * M;
  const descKey = opts.descKey ?? 'desc';
  const size = opts.size ?? 8.5;
  const pad = 6;
  const head = () => {
    const y = doc.y;
    doc.rect(M, y, width, 22).fill(C.navy);
    let x = M;
    for (const c of cols) {
      doc
        .font('SB')
        .fontSize(7)
        .fillColor(C.white)
        .text(c.title.toUpperCase(), x + pad, y + 8, {
          width: c.w - 2 * pad,
          align: c.align ?? 'left',
          characterSpacing: 0.6,
          lineBreak: false,
        });
      x += c.w;
    }
    doc.y = y + 22;
  };
  ensure(doc, 60, r);
  head();
  for (const row of rows) {
    const section = row.kind === 'section';
    const padY = section ? 6 : 4.5;
    const fontOf = (k: string) => (section ? (k === 'no' ? 'B' : 'SB') : k === 'model' ? 'M' : 'R');
    let h = 0;
    for (const c of cols) {
      const t = row.cells[c.key] ?? '';
      doc.font(fontOf(c.key)).fontSize(section ? size + 0.5 : size);
      let hh = t ? doc.heightOfString(t, { width: c.w - 2 * pad }) : 0;
      if (row.sub && c.key === descKey) {
        doc.font('R').fontSize(size - 0.5);
        hh += 2 + doc.heightOfString(row.sub, { width: c.w - 2 * pad });
      }
      h = Math.max(h, hh);
    }
    h += padY * 2;
    if (doc.y + h + (section ? 24 : 0) > doc.page.height - BOTTOM) {
      newPage(doc, r);
      head();
    }
    const y = doc.y;
    if (section) {
      doc.rect(M, y, width, h).fill(C.ground);
      doc.rect(M, y, 3, h).fill(C.orange);
    }
    let x = M;
    for (const c of cols) {
      const t = row.cells[c.key] ?? '';
      const colour = section
        ? c.key === 'no'
          ? C.orange
          : C.navy
        : c.key === 'model' || c.key === 'no'
          ? C.grey
          : C.ink;
      doc
        .font(fontOf(c.key))
        .fontSize(section ? size + 0.5 : size)
        .fillColor(colour)
        .text(t, x + pad, y + padY, { width: c.w - 2 * pad, align: c.align ?? 'left' });
      if (row.sub && c.key === descKey)
        doc
          .font('R')
          .fontSize(size - 0.5)
          .fillColor(C.grey)
          .text(row.sub, x + pad, doc.y + 2, { width: c.w - 2 * pad });
      x += c.w;
    }
    doc
      .moveTo(M, y + h)
      .lineTo(M + width, y + h)
      .lineWidth(0.5)
      .strokeColor(C.line)
      .stroke();
    doc.y = y + h;
  }
}

/**
 * Totals at the right: plain rows, then the grand total in a navy box.
 * Rows flagged `accent` (a discount) are orange.
 */
export function totals(
  doc: PDFKit.PDFDocument,
  rows: [string, string, boolean?][],
  grand: [string, string],
  r: Running,
  after: [string, string][] = [],
) {
  const W = doc.page.width;
  const bw = 280;
  const x = W - M - bw;
  doc.y += 14;
  ensure(doc, rows.length * 17 + 46 + after.length * 15, r);
  let y = doc.y;
  for (const [k, v, accent] of rows) {
    doc
      .font(accent ? 'M' : 'R')
      .fontSize(9)
      .fillColor(accent ? C.orange : C.ink);
    doc.text(k, x, y, { width: bw - 115 });
    doc.text(v, x + bw - 115, y, { width: 115, align: 'right' });
    y += 17;
  }
  doc.rect(x - 14, y + 2, bw + 14, 40).fill(C.navy);
  doc
    .font('SB')
    .fontSize(7.5)
    .fillColor('#B8C4D8')
    .text(grand[0].toUpperCase(), x, y + 13, { width: 125, characterSpacing: 0.5 });
  doc
    .font('D')
    .fontSize(15)
    .fillColor(C.white)
    .text(grand[1], x + 115, y + 14, { width: bw - 127, align: 'right', lineBreak: false });
  y += 50;
  for (const [k, v] of after) {
    doc.font('R').fontSize(8).fillColor(C.grey);
    doc.text(k, x, y, { width: bw - 115 });
    doc.text(v, x + bw - 115, y, { width: 115, align: 'right' });
    y += 15;
  }
  doc.y = y + 8;
}

/** A heading and a paragraph; lines become bullets when `bullets` is set. */
export function block(
  doc: PDFKit.PDFDocument,
  title: string,
  body: string,
  r: Running,
  opts: { bullets?: boolean; size?: number } = {},
) {
  const W = doc.page.width;
  const width = W - 2 * M;
  const size = opts.size ?? 8.5;
  const items = opts.bullets
    ? body
        .split('\n')
        .map((l) => l.replace(/^[-–•*]\s*/, '').trim())
        .filter(Boolean)
    : [body];
  doc.font('R').fontSize(size);
  const first = doc.heightOfString(items[0] ?? '', { width: width - 14 });
  ensure(doc, 22 + first, r);
  doc.font('SB').fontSize(10).fillColor(C.navy).text(title, M, doc.y, { width });
  doc.y += 5;
  for (const item of items) {
    doc.font('R').fontSize(size);
    const h = doc.heightOfString(item, { width: width - 14, lineGap: 1.5 });
    ensure(doc, h + 4, r);
    const y = doc.y;
    if (opts.bullets) doc.rect(M, y + 3.5, 4, 4).fill(C.orange);
    doc
      .font('R')
      .fontSize(size)
      .fillColor(C.ink)
      .text(item, opts.bullets ? M + 12 : M, y, {
        width: opts.bullets ? width - 12 : width,
        lineGap: 1.5,
      });
    doc.y += 4;
  }
  doc.y += 8;
}

/** Label / value rows of terms, two per line, in grey tiles. */
export function termTiles(doc: PDFKit.PDFDocument, terms: [string, string | null][], r: Running) {
  const W = doc.page.width;
  const list = terms.filter((t): t is [string, string] => !!t[1]);
  const gap = 10;
  const cw = (W - 2 * M - gap) / 2;
  for (let i = 0; i < list.length; i += 2) {
    const pair = list.slice(i, i + 2);
    doc.font('M').fontSize(9);
    const h = Math.max(...pair.map(([, v]) => doc.heightOfString(v, { width: cw - 28 }))) + 32;
    ensure(doc, h + gap, r);
    const y = doc.y;
    pair.forEach(([k, v], j) => {
      const x = M + j * (cw + gap);
      doc.rect(x, y, cw, h).fill(C.ground);
      doc
        .font('SB')
        .fontSize(7)
        .fillColor(C.orange)
        .text(k.toUpperCase(), x + 14, y + 10, { characterSpacing: 1, lineBreak: false });
      doc
        .font('M')
        .fontSize(9)
        .fillColor(C.ink)
        .text(v, x + 14, y + 23, { width: cw - 28 });
    });
    doc.y = y + h + gap;
  }
  doc.y += 6;
}

/** Signature boxes side by side, each with labelled lines to sign on. */
export function signatures(
  doc: PDFKit.PDFDocument,
  boxes: { label: string; rows: string[] }[],
  r: Running,
) {
  const W = doc.page.width;
  const gap = 12;
  const bw = (W - 2 * M - gap * (boxes.length - 1)) / boxes.length;
  const h = 34 + Math.max(...boxes.map((b) => b.rows.length)) * 28;
  ensure(doc, h + 10, r);
  const y = doc.y;
  boxes.forEach((b, i) => {
    const x = M + i * (bw + gap);
    doc.roundedRect(x, y, bw, h, 5).lineWidth(0.8).strokeColor(C.line).stroke();
    doc
      .font('SB')
      .fontSize(8.5)
      .fillColor(C.navy)
      .text(b.label, x + 12, y + 12, { width: bw - 24 });
    b.rows.forEach((row, j) => {
      const ry = y + 34 + j * 28 + 16;
      doc
        .moveTo(x + 12, ry)
        .lineTo(x + bw - 12, ry)
        .lineWidth(0.5)
        .strokeColor(C.soft)
        .stroke();
      doc
        .font('R')
        .fontSize(7)
        .fillColor(C.grey)
        .text(row, x + 12, ry + 3, { width: bw - 24, lineBreak: false });
    });
  });
  doc.y = y + h + 12;
}

/** Small grey print, e.g. a closing remark. */
export function smallPrint(doc: PDFKit.PDFDocument, text: string, r: Running) {
  const width = doc.page.width - 2 * M;
  doc.font('R').fontSize(7.5);
  ensure(doc, doc.heightOfString(text, { width }) + 6, r);
  doc.fillColor(C.grey).text(text, M, doc.y, { width });
  doc.y += 6;
}

/**
 * Footer on every page (except the cover, when there is one), the watermark,
 * then end the document.
 */
export function finish(
  doc: PDFKit.PDFDocument,
  done: Promise<Buffer>,
  o: {
    company: { legal_name: string; vat_trn: string | null; address: Address };
    watermark?: string | null;
    note?: string;
    skipFirst?: boolean;
  },
) {
  const range = doc.bufferedPageRange();
  for (let p = range.start; p < range.start + range.count; p++) {
    doc.switchToPage(p);
    const W = doc.page.width;
    const H = doc.page.height;
    if (!(o.skipFirst && p === range.start)) {
      doc
        .moveTo(M, H - 42)
        .lineTo(W - M, H - 42)
        .lineWidth(0.6)
        .strokeColor(C.line)
        .stroke();
      const left =
        o.note ??
        [
          o.company.legal_name,
          addressLines(o.company.address).slice(-1)[0],
          o.company.vat_trn && `TRN ${o.company.vat_trn}`,
        ]
          .filter(Boolean)
          .join('  ·  ');
      doc
        .font('R')
        .fontSize(6.8)
        .fillColor(o.note ? C.red : C.soft)
        .text(left, M, H - 32, { width: W - 2 * M - 80, lineBreak: false });
      doc
        .fillColor(C.soft)
        .text(`Page ${p - range.start + 1} of ${range.count}`, W - M - 80, H - 32, {
          width: 80,
          align: 'right',
          lineBreak: false,
        });
    }
    if (o.watermark) {
      doc.save();
      doc.rotate(-35, { origin: [W / 2, H / 2] });
      doc
        .font('B')
        .fontSize(64)
        .fillColor(C.red)
        .opacity(0.12)
        .text(o.watermark, 0, H / 2 - 40, { width: W, align: 'center', lineBreak: false });
      doc.restore();
      doc.opacity(1);
    }
  }
  doc.end();
  return done;
}
