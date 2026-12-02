import { PublicClientApplication, type AccountInfo } from '@azure/msal-browser';

/**
 * Writes edits into the real workbook in OneDrive through Excel's own engine
 * (Microsoft Graph workbook API), as the signed-in person: Excel recalculates,
 * co-authors in Excel online see the change at once, and OneDrive's version
 * history shows who changed what. Microsoft only allows this API with a
 * person's sign-in (not the ERP's background access), hence the one-off
 * "Sign in with Microsoft" on the sheet.
 */

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPES = ['Files.ReadWrite.All'];

let msal: PublicClientApplication | null = null;
let msalFor = '';

export interface MicrosoftApp {
  tenant_id: string;
  client_id: string;
}

async function client(app: MicrosoftApp) {
  const key = `${app.tenant_id}/${app.client_id}`;
  if (msal && msalFor === key) return msal;
  msal = new PublicClientApplication({
    auth: {
      clientId: app.client_id,
      authority: `https://login.microsoftonline.com/${app.tenant_id}`,
      redirectUri: `${window.location.origin}/msal-redirect.html`,
    },
    cache: { cacheLocation: 'localStorage' },
  });
  await msal.initialize();
  msalFor = key;
  return msal;
}

/** A token for tests and local checks without Microsoft (development builds only). */
const testToken = () =>
  import.meta.env.DEV ? (sessionStorage.getItem('erp.graphTestToken') ?? null) : null;

export async function signedInAccount(app: MicrosoftApp): Promise<AccountInfo | null> {
  if (testToken()) return { username: 'test@shashat.local', name: 'Test' } as AccountInfo;
  const m = await client(app);
  return m.getActiveAccount() ?? m.getAllAccounts()[0] ?? null;
}

export async function signIn(app: MicrosoftApp) {
  const m = await client(app);
  const res = await m.loginPopup({ scopes: SCOPES, prompt: 'select_account' });
  m.setActiveAccount(res.account);
  return res.account;
}

export async function signOut(app: MicrosoftApp) {
  const m = await client(app);
  const account = m.getActiveAccount() ?? m.getAllAccounts()[0];
  if (account) await m.clearCache({ account });
}

async function token(app: MicrosoftApp) {
  const t = testToken();
  if (t) return t;
  const m = await client(app);
  const account = m.getActiveAccount() ?? m.getAllAccounts()[0];
  if (!account) throw new Error('Sign in with Microsoft to edit');
  try {
    return (await m.acquireTokenSilent({ scopes: SCOPES, account })).accessToken;
  } catch {
    return (await m.acquireTokenPopup({ scopes: SCOPES, account })).accessToken;
  }
}

export const a1 = (r: number, c: number) => {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26))
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return `${s}${r + 1}`;
};
const quote = (name: string) => `'${name.replace(/'/g, "''")}'`;

export interface RangeData {
  address: string;
  values: unknown[][];
  formulas: unknown[][];
  text: string[][];
}

/** One open workbook in OneDrive, edited through a persistent Excel session. */
export class GraphWorkbook {
  private session: string | null = null;
  private readonly base: string;

  constructor(
    private readonly app: MicrosoftApp,
    driveId: string,
    itemId: string,
  ) {
    this.base = `${GRAPH}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/workbook`;
  }

  private async call<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
    if (!this.session && retry) await this.open();
    const res = await fetch(`${this.base}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${await token(this.app)}`,
        'content-type': 'application/json',
        ...(this.session ? { 'workbook-session-id': this.session } : {}),
        ...(init.headers ?? {}),
      },
    });
    if (res.status === 429 || res.status === 503 || res.status === 504) {
      await new Promise((r) => setTimeout(r, (Number(res.headers.get('retry-after')) || 2) * 1000));
      return this.call(path, init, retry);
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string };
      };
      // Sessions expire after a few idle minutes: open a new one and try again.
      if (retry && /session/i.test(`${body.error?.code ?? ''} ${body.error?.message ?? ''}`)) {
        this.session = null;
        await this.open();
        return this.call(path, init, false);
      }
      if (res.status === 403)
        throw new Error('Microsoft says you may not edit this file: ask its owner for edit access');
      throw new Error(body.error?.message ?? `Excel could not save the change (${res.status})`);
    }
    return (res.status === 204 ? {} : await res.json()) as T;
  }

  async open() {
    const res = await fetch(`${this.base}/createSession`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await token(this.app)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ persistChanges: true }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(body.error?.message ?? `Excel could not open the file (${res.status})`);
    }
    this.session = ((await res.json()) as { id: string }).id;
  }

  async close() {
    if (!this.session) return;
    await fetch(`${this.base}/closeSession`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await token(this.app)}`,
        'workbook-session-id': this.session,
      },
    }).catch(() => undefined);
    this.session = null;
  }

  private range(sheet: string, address: string) {
    return `/worksheets/${encodeURIComponent(quote(sheet))}/range(address='${address}')`;
  }

  /** Set a cell to a value or a formula (text starting with "="). */
  setCell(sheet: string, r: number, c: number, content: string | number | boolean | null) {
    const body =
      typeof content === 'string' && content.startsWith('=')
        ? { formulas: [[content]] }
        : { values: [[content ?? '']] };
    return this.call(this.range(sheet, a1(r, c)), { method: 'PATCH', body: JSON.stringify(body) });
  }

  async setFormat(
    sheet: string,
    r: number,
    c: number,
    f: {
      bold?: boolean;
      italic?: boolean;
      underline?: boolean;
      strike?: boolean;
      color?: string;
      size?: number;
      name?: string;
      fill?: string | null;
      horizontal?: string;
      vertical?: string;
      wrap?: boolean;
    },
  ) {
    const base = this.range(sheet, a1(r, c));
    const font = Object.fromEntries(
      Object.entries({
        bold: f.bold,
        italic: f.italic,
        underline: f.underline === undefined ? undefined : f.underline ? 'Single' : 'None',
        strikethrough: f.strike,
        color: f.color,
        size: f.size,
        name: f.name,
      }).filter(([, v]) => v !== undefined),
    );
    if (Object.keys(font).length)
      await this.call(`${base}/format/font`, { method: 'PATCH', body: JSON.stringify(font) });
    if (f.fill !== undefined)
      await (f.fill
        ? this.call(`${base}/format/fill`, {
            method: 'PATCH',
            body: JSON.stringify({ color: f.fill }),
          })
        : this.call(`${base}/format/fill/clear`, { method: 'POST' }));
    const align = Object.fromEntries(
      Object.entries({
        horizontalAlignment: f.horizontal,
        verticalAlignment: f.vertical,
        wrapText: f.wrap,
      }).filter(([, v]) => v !== undefined),
    );
    if (Object.keys(align).length)
      await this.call(`${base}/format`, { method: 'PATCH', body: JSON.stringify(align) });
  }

  /** Insert or delete whole rows/columns (indexes from 0, inclusive). */
  insert(sheet: string, type: 'row' | 'column', from: number, count: number) {
    const address =
      type === 'row'
        ? `${from + 1}:${from + count}`
        : `${colLetters(from)}:${colLetters(from + count - 1)}`;
    return this.call(`${this.range(sheet, address)}/insert`, {
      method: 'POST',
      body: JSON.stringify({ shift: type === 'row' ? 'Down' : 'Right' }),
    });
  }

  remove(sheet: string, type: 'row' | 'column', from: number, to: number) {
    const address =
      type === 'row' ? `${from + 1}:${to + 1}` : `${colLetters(from)}:${colLetters(to)}`;
    return this.call(`${this.range(sheet, address)}/delete`, {
      method: 'POST',
      body: JSON.stringify({ shift: type === 'row' ? 'Up' : 'Left' }),
    });
  }

  /** One row's cells (columns 0..lastCol) as R1C1 formulas, constants as they are. */
  async rowR1C1(sheet: string, r: number, lastCol: number) {
    const res = await this.call<{ formulasR1C1: unknown[][] }>(
      `${this.range(sheet, `A${r + 1}:${a1(r, lastCol)}`)}?$select=formulasR1C1`,
    );
    return res.formulasR1C1[0] ?? [];
  }

  /** Write rows of R1C1 formulas/constants starting at row r, column A. */
  setRowsR1C1(sheet: string, r: number, rows: unknown[][]) {
    const lastCol = Math.max(...rows.map((x) => x.length)) - 1;
    return this.call(this.range(sheet, `A${r + 1}:${a1(r + rows.length - 1, lastCol)}`), {
      method: 'PATCH',
      body: JSON.stringify({ formulasR1C1: rows }),
    });
  }

  /** The sheet's used range as Excel now has it: values, formulas and the text Excel shows. */
  usedRange(sheet: string) {
    return this.call<RangeData>(
      `/worksheets/${encodeURIComponent(quote(sheet))}/usedRange?$select=address,values,formulas,text`,
    );
  }
}

const colLetters = (c: number) => a1(0, c).replace(/\d+$/, '');

/** Top-left cell of a range address such as "Sheet1!B2:K40" -> {r, c} from 0. */
export function rangeOrigin(address: string) {
  const cell = address.split('!').pop()!.split(':')[0]!.replace(/\$/g, '');
  const m = /^([A-Z]+)(\d+)$/.exec(cell);
  if (!m) return { r: 0, c: 0 };
  const c = m[1]!.split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  return { r: Number(m[2]) - 1, c };
}
