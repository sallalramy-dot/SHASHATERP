/**
 * A small spreadsheet formula engine for workbooks attached to records.
 *
 * Cells hold what a person typed: a number ("1200", "1,200", "20%"), text, or
 * a formula starting with "=". Formulas support + - * / ^ & and comparisons,
 * parentheses, cell references (B3, $B$3), ranges (B3:D9) and the common
 * functions listed in FUNCTIONS. References are relative unless marked with $,
 * so copying or filling a formula shifts them as Excel does.
 *
 * It runs the same way in the browser and on the server, so a later service
 * (for example an assistant drafting a costing) can calculate a sheet without
 * a person opening it.
 */

export type CellInputs = Record<string, string>;
export type CellValue = number | string | boolean | FormulaError;

export class FormulaError {
  constructor(
    public readonly code:
      '#REF!' | '#DIV/0!' | '#NAME?' | '#VALUE!' | '#N/A' | '#CYCLE!' | '#ERROR!',
  ) {}
  toString() {
    return this.code;
  }
}
export const isError = (v: unknown): v is FormulaError => v instanceof FormulaError;

export const MAX_COLS = 52; // A..AZ
export const MAX_ROWS = 2000;

// ---------------------------------------------------------------------------
// Cell addresses
// ---------------------------------------------------------------------------

export function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26))
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
export function colIndex(name: string): number {
  let n = 0;
  for (const ch of name.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
export const address = (col: number, row: number) => `${colName(col)}${row + 1}`;
export function parseAddress(a: string): { col: number; row: number } | null {
  const m = /^\$?([A-Za-z]{1,2})\$?(\d{1,5})$/.exec(a);
  if (!m) return null;
  const col = colIndex(m[1]);
  const row = Number(m[2]) - 1;
  if (col < 0 || col >= MAX_COLS || row < 0 || row >= MAX_ROWS) return null;
  return { col, row };
}

// ---------------------------------------------------------------------------
// Tokenizer and parser
// ---------------------------------------------------------------------------

type Tok =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'ref'; v: string }
  | { t: 'name'; v: string }
  | { t: 'op'; v: string };

const TOKEN =
  /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+)|"((?:[^"]|"")*)"|(\$?[A-Za-z]{1,2}\$?\d{1,5})(?![A-Za-z0-9_(])|([A-Za-z_][A-Za-z0-9_.]*)|(<>|<=|>=|[-+*/^&=<>(),:%]))/y;

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  TOKEN.lastIndex = 0;
  let i = 0;
  while (i < src.length) {
    if (/\s/.test(src[i])) {
      i++;
      continue;
    }
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m) throw new FormulaError('#ERROR!');
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'str', v: m[2].replace(/""/g, '"') });
    else if (m[3] !== undefined) out.push({ t: 'ref', v: m[3] });
    else if (m[4] !== undefined) out.push({ t: 'name', v: m[4].toUpperCase() });
    else out.push({ t: 'op', v: m[5] });
    i = TOKEN.lastIndex;
  }
  return out;
}

type Node =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'bool'; v: boolean }
  | { k: 'ref'; col: number; row: number }
  | { k: 'range'; c1: number; r1: number; c2: number; r2: number }
  | { k: 'un'; op: string; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'call'; name: string; args: Node[] }
  | { k: 'err'; e: FormulaError };

function parse(src: string): Node {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => toks[p]?.t === 'op' && toks[p].v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new FormulaError('#ERROR!');
    p++;
  };
  const LEVELS = [['=', '<>', '<', '>', '<=', '>='], ['&'], ['+', '-'], ['*', '/'], ['^']];
  const binary = (level: number): Node => {
    if (level === LEVELS.length) return unary();
    let a = binary(level + 1);
    for (let tk = toks[p]; tk?.t === 'op' && LEVELS[level].includes(tk.v); tk = toks[p]) {
      p++;
      const op = tk.v;
      a = { k: 'bin', op, a, b: binary(level + 1) };
    }
    return a;
  };
  const unary = (): Node => {
    if (isOp('-') || isOp('+')) {
      const op = (toks[p++] as { v: string }).v;
      return { k: 'un', op, a: unary() };
    }
    let n = primary();
    while (isOp('%')) {
      p++;
      n = { k: 'bin', op: '/', a: n, b: { k: 'num', v: 100 } };
    }
    return n;
  };
  const primary = (): Node => {
    const tk = peek();
    if (!tk) throw new FormulaError('#ERROR!');
    p++;
    if (tk.t === 'num') return { k: 'num', v: tk.v };
    if (tk.t === 'str') return { k: 'str', v: tk.v };
    if (tk.t === 'ref') {
      const a = parseAddress(tk.v);
      if (isOp(':')) {
        p++;
        const end = peek();
        if (end?.t !== 'ref') throw new FormulaError('#ERROR!');
        p++;
        const b = parseAddress(end.v);
        if (!a || !b) return { k: 'err', e: new FormulaError('#REF!') };
        return {
          k: 'range',
          c1: Math.min(a.col, b.col),
          r1: Math.min(a.row, b.row),
          c2: Math.max(a.col, b.col),
          r2: Math.max(a.row, b.row),
        };
      }
      return a ? { k: 'ref', ...a } : { k: 'err', e: new FormulaError('#REF!') };
    }
    if (tk.t === 'name') {
      if (isOp('(')) {
        p++;
        const args: Node[] = [];
        if (!isOp(')')) {
          args.push(binary(0));
          while (isOp(',')) {
            p++;
            args.push(binary(0));
          }
        }
        expect(')');
        return { k: 'call', name: tk.v, args };
      }
      if (tk.v === 'TRUE' || tk.v === 'FALSE') return { k: 'bool', v: tk.v === 'TRUE' };
      return { k: 'err', e: new FormulaError('#NAME?') };
    }
    if (tk.t === 'op' && tk.v === '(') {
      const n = binary(0);
      expect(')');
      return n;
    }
    throw new FormulaError('#ERROR!');
  };
  const node = binary(0);
  if (p !== toks.length) throw new FormulaError('#ERROR!');
  return node;
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/** What a typed (non-formula) cell means: a number, a percentage, or text. */
export function literal(raw: string): number | string {
  const s = raw.trim();
  if (s === '') return '';
  if (/^[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?%?$/.test(s) && /\d/.test(s)) {
    const n = Number(s.replace(/[,%]/g, ''));
    return s.endsWith('%') ? n / 100 : n;
  }
  return raw;
}

function toNumber(v: CellValue): number | FormulaError {
  if (isError(v)) return v;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === '') return 0;
  const l = literal(v);
  return typeof l === 'number' ? l : new FormulaError('#VALUE!');
}
const toText = (v: CellValue) =>
  typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : typeof v === 'number' ? String(v) : String(v);
const truthy = (v: CellValue): boolean | FormulaError => {
  if (isError(v)) return v;
  if (typeof v === 'string') return v !== '' && v.toUpperCase() !== 'FALSE';
  return Boolean(v);
};

type Arg = CellValue | CellValue[];
/** Numbers from arguments: ranges skip text and blanks, as in Excel. */
function numbers(args: Arg[]): number[] | FormulaError {
  const out: number[] = [];
  for (const a of args) {
    if (Array.isArray(a)) {
      for (const v of a) {
        if (isError(v)) return v;
        if (typeof v === 'number') out.push(v);
      }
    } else {
      const n = toNumber(a);
      if (isError(n)) return n;
      out.push(n);
    }
  }
  return out;
}
const round = (n: number, d: number, mode: 'near' | 'up' | 'down') => {
  const f = 10 ** d;
  const x = Math.abs(n) * f;
  const r =
    mode === 'near'
      ? Math.round(x + 1e-9)
      : mode === 'up'
        ? Math.ceil(x - 1e-9)
        : Math.floor(x + 1e-9);
  return (Math.sign(n) * r) / f;
};
const scalar = (a: Arg): CellValue => (Array.isArray(a) ? (a[0] ?? '') : a);

const FUNCTIONS: Record<string, (args: Arg[]) => CellValue> = {
  SUM: (a) => {
    const n = numbers(a);
    return isError(n) ? n : n.reduce((s, x) => s + x, 0);
  },
  PRODUCT: (a) => {
    const n = numbers(a);
    return isError(n) ? n : n.reduce((s, x) => s * x, 1);
  },
  AVERAGE: (a) => {
    const n = numbers(a);
    if (isError(n)) return n;
    return n.length ? n.reduce((s, x) => s + x, 0) / n.length : new FormulaError('#DIV/0!');
  },
  MIN: (a) => {
    const n = numbers(a);
    return isError(n) ? n : n.length ? Math.min(...n) : 0;
  },
  MAX: (a) => {
    const n = numbers(a);
    return isError(n) ? n : n.length ? Math.max(...n) : 0;
  },
  COUNT: (a) => a.flat().filter((v) => typeof v === 'number').length,
  COUNTA: (a) => a.flat().filter((v) => v !== '').length,
  ABS: (a) => {
    const n = toNumber(scalar(a[0] ?? ''));
    return isError(n) ? n : Math.abs(n);
  },
  ROUND: (a) => roundFn(a, 'near'),
  ROUNDUP: (a) => roundFn(a, 'up'),
  ROUNDDOWN: (a) => roundFn(a, 'down'),
  IF: (a) => {
    const c = truthy(scalar(a[0] ?? ''));
    if (isError(c)) return c;
    return scalar(c ? (a[1] ?? true) : (a[2] ?? false));
  },
  IFERROR: (a) => {
    const v = scalar(a[0] ?? '');
    return isError(v) ? scalar(a[1] ?? '') : v;
  },
  AND: (a) => {
    for (const v of a.flat()) {
      const b = truthy(v);
      if (isError(b)) return b;
      if (!b) return false;
    }
    return true;
  },
  OR: (a) => {
    for (const v of a.flat()) {
      const b = truthy(v);
      if (isError(b)) return b;
      if (b) return true;
    }
    return false;
  },
  NOT: (a) => {
    const b = truthy(scalar(a[0] ?? ''));
    return isError(b) ? b : !b;
  },
  CONCAT: (a) => {
    const flat = a.flat();
    const e = flat.find(isError);
    return e ?? flat.map(toText).join('');
  },
  // Evaluated in evaluateSheet, which needs the range's shape.
  VLOOKUP: () => new FormulaError('#ERROR!'),
  LEN: (a) => toText(scalar(a[0] ?? '')).length,
  UPPER: (a) => toText(scalar(a[0] ?? '')).toUpperCase(),
  LOWER: (a) => toText(scalar(a[0] ?? '')).toLowerCase(),
};
function roundFn(a: Arg[], mode: 'near' | 'up' | 'down'): CellValue {
  const n = toNumber(scalar(a[0] ?? ''));
  const d = toNumber(scalar(a[1] ?? 0));
  if (isError(n)) return n;
  if (isError(d)) return d;
  return round(n, Math.trunc(d), mode);
}
export const FUNCTION_NAMES = Object.keys(FUNCTIONS);

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** Calculate every cell of a sheet. Returns the value of each non-empty cell. */
export function evaluateSheet(cells: CellInputs): Record<string, CellValue> {
  const values: Record<string, CellValue> = {};
  const parsed = new Map<string, Node>();
  const visiting = new Set<string>();

  const cell = (key: string): CellValue => {
    if (key in values) return values[key];
    const raw = cells[key];
    if (raw === undefined || raw === '') return '';
    if (!raw.startsWith('=') || raw.length === 1) return (values[key] = literal(raw));
    if (visiting.has(key)) return new FormulaError('#CYCLE!');
    visiting.add(key);
    let v: CellValue;
    try {
      let node = parsed.get(key);
      if (!node) parsed.set(key, (node = parse(raw.slice(1))));
      v = scalar(evaluate(node));
    } catch (e) {
      v = isError(e) ? e : new FormulaError('#ERROR!');
    }
    visiting.delete(key);
    if (typeof v === 'number' && !Number.isFinite(v)) v = new FormulaError('#VALUE!');
    // A cell in a cycle reports the cycle rather than a stale value.
    return (values[key] = v);
  };

  const evaluate = (n: Node): Arg => {
    switch (n.k) {
      case 'num':
        return n.v;
      case 'str':
        return n.v;
      case 'bool':
        return n.v;
      case 'err':
        return n.e;
      case 'ref':
        return cell(address(n.col, n.row));
      case 'range': {
        if ((n.c2 - n.c1 + 1) * (n.r2 - n.r1 + 1) > 100_000) return new FormulaError('#REF!');
        const out: CellValue[] = [];
        for (let r = n.r1; r <= n.r2; r++)
          for (let c = n.c1; c <= n.c2; c++) out.push(cell(address(c, r)));
        return out;
      }
      case 'un': {
        const v = toNumber(scalar(evaluate(n.a)));
        return isError(v) ? v : n.op === '-' ? -v : v;
      }
      case 'bin': {
        const a = scalar(evaluate(n.a));
        const b = scalar(evaluate(n.b));
        if (isError(a)) return a;
        if (isError(b)) return b;
        if (n.op === '&') return toText(a) + toText(b);
        if (['=', '<>', '<', '>', '<=', '>='].includes(n.op)) {
          const both = typeof a === 'number' && typeof b === 'number';
          const x = both ? a : toText(a).toLowerCase();
          const y = both ? b : toText(b).toLowerCase();
          switch (n.op) {
            case '=':
              return x === y;
            case '<>':
              return x !== y;
            case '<':
              return x < y;
            case '>':
              return x > y;
            case '<=':
              return x <= y;
            default:
              return x >= y;
          }
        }
        const x = toNumber(a);
        const y = toNumber(b);
        if (isError(x)) return x;
        if (isError(y)) return y;
        switch (n.op) {
          case '+':
            return x + y;
          case '-':
            return x - y;
          case '*':
            return x * y;
          case '/':
            return y === 0 ? new FormulaError('#DIV/0!') : x / y;
          default:
            return x ** y;
        }
      }
      case 'call': {
        const fn = FUNCTIONS[n.name];
        if (!fn) return new FormulaError('#NAME?');
        // IF and IFERROR only evaluate the branch they need.
        if (n.name === 'IF') {
          const c = truthy(scalar(evaluate(n.args[0] ?? { k: 'str', v: '' })));
          if (isError(c)) return c;
          const branch = c ? n.args[1] : n.args[2];
          return branch ? scalar(evaluate(branch)) : c;
        }
        if (n.name === 'VLOOKUP') {
          // Exact match on the first column of the range (Excel's FALSE mode).
          const [k, range, ci] = n.args;
          if (!k || !range || !ci) return new FormulaError('#ERROR!');
          if (range.k !== 'range') return new FormulaError('#REF!');
          const key = scalar(evaluate(k));
          const idx = toNumber(scalar(evaluate(ci)));
          if (isError(key)) return key;
          if (isError(idx)) return idx;
          if (idx < 1 || range.c1 + idx - 1 > range.c2) return new FormulaError('#REF!');
          const want = typeof key === 'number' ? key : toText(key).toLowerCase();
          for (let r = range.r1; r <= range.r2; r++) {
            const v = cell(address(range.c1, r));
            const got = typeof v === 'number' ? v : toText(v).toLowerCase();
            if (got === want) return cell(address(range.c1 + Math.trunc(idx) - 1, r));
          }
          return new FormulaError('#N/A');
        }
        if (n.name === 'IFERROR') {
          const v = scalar(evaluate(n.args[0] ?? { k: 'str', v: '' }));
          return isError(v) && n.args[1] ? scalar(evaluate(n.args[1])) : v;
        }
        return fn(n.args.map(evaluate));
      }
    }
  };

  for (const key of Object.keys(cells)) cell(key);
  return values;
}

/**
 * Shift the relative references of a formula, as when it is copied or filled
 * to another cell. References that would move off the sheet become #REF!.
 */
export function shiftFormula(raw: string, dCol: number, dRow: number): string {
  if (!raw.startsWith('=') || (!dCol && !dRow)) return raw;
  // Split out string literals so text inside quotes is never changed.
  return raw.replace(
    /("(?:[^"]|"")*")|(\$?)([A-Za-z]{1,2})(\$?)(\d{1,5})(?![A-Za-z0-9_(])/g,
    (m, str, cAbs, c, rAbs, r, offset: number, all: string) => {
      if (str) return str;
      const before = all[offset - 1];
      if (before && /[A-Za-z0-9_.]/.test(before)) return m;
      const col = cAbs ? colIndex(c) : colIndex(c) + dCol;
      const row = rAbs ? Number(r) - 1 : Number(r) - 1 + dRow;
      if (col < 0 || row < 0 || col >= MAX_COLS || row >= MAX_ROWS) return '#REF!';
      return `${cAbs}${colName(col)}${rAbs}${row + 1}`;
    },
  );
}

/** Show a value the way a sheet does: numbers with separators, errors as codes. */
export function formatValue(v: CellValue, locale?: string): string {
  if (isError(v)) return v.code;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number')
    return v.toLocaleString(locale ?? 'en-US', { maximumFractionDigits: 6 });
  return v;
}
