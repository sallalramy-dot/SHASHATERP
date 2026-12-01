/**
 * A small Microsoft Graph client for app-only access (client credentials):
 * token caching, paging and polite retries on throttling (429/503).
 */
export interface GraphSettings {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  loginUrl: string;
}

export interface DriveItem {
  id: string;
  name?: string;
  size?: number;
  cTag?: string;
  eTag?: string;
  webUrl?: string;
  lastModifiedDateTime?: string;
  file?: { mimeType?: string };
  folder?: { childCount?: number };
  root?: unknown;
  deleted?: unknown;
  parentReference?: { driveId?: string; id?: string; path?: string };
}

export class GraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GraphClient {
  private token?: { value: string; until: number };

  constructor(private readonly s: GraphSettings) {}

  private async accessToken() {
    if (this.token && this.token.until > Date.now() + 60_000) return this.token.value;
    const res = await fetch(
      `${this.s.loginUrl}/${encodeURIComponent(this.s.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: this.s.clientId,
          client_secret: this.s.clientSecret,
          scope: 'https://graph.microsoft.com/.default',
          grant_type: 'client_credentials',
        }),
      },
    );
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error_description?: string;
    };
    if (!res.ok || !body.access_token)
      throw new GraphError(
        `Microsoft sign-in failed: ${body.error_description?.split('\r\n')[0] ?? res.status}`,
        res.status,
      );
    this.token = { value: body.access_token, until: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return body.access_token;
  }

  /** A request with retries on throttling. `path` is relative to the Graph base, or a full URL. */
  async request(path: string, init: RequestInit = {}, attempt = 0): Promise<Response> {
    const url = /^https?:/.test(path) ? path : `${this.s.baseUrl}${path}`;
    const res = await fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${await this.accessToken()}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });
    if ((res.status === 429 || res.status === 503 || res.status === 504) && attempt < 5) {
      const wait = Number(res.headers.get('retry-after')) || 2 ** attempt;
      await sleep(Math.min(wait, 60) * 1000);
      return this.request(path, init, attempt + 1);
    }
    if (res.status === 401 && attempt === 0) {
      this.token = undefined;
      return this.request(path, init, 1);
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new GraphError(
        body.error?.message ?? `Microsoft Graph error ${res.status}`,
        res.status,
      );
    }
    return res;
  }

  async json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.request(path, init);
    return (res.status === 204 ? {} : await res.json()) as T;
  }

  /** Every item of a paged collection. */
  async *pages<T>(path: string): AsyncGenerator<{ value: T[]; deltaLink?: string }> {
    let next: string | undefined = path;
    while (next) {
      const page: {
        value: T[];
        '@odata.nextLink'?: string;
        '@odata.deltaLink'?: string;
      } = await this.json(next);
      yield { value: page.value ?? [], deltaLink: page['@odata.deltaLink'] };
      next = page['@odata.nextLink'];
    }
  }

  async download(driveId: string, itemId: string): Promise<Buffer> {
    const res = await this.request(
      `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`,
    );
    return Buffer.from(await res.arrayBuffer());
  }

  /** The drive item behind a sharing link or a OneDrive/SharePoint web address. */
  shareItem(url: string) {
    const token = `u!${Buffer.from(url).toString('base64url')}`;
    return this.json<DriveItem>(`/shares/${token}/driveItem`);
  }
}
