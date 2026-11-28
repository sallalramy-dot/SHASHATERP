/**
 * Thin API client. The token comes from sign-in; the company id from the
 * company switcher. ASSUMPTION: production sign-in uses MSAL (Microsoft
 * Entra ID) to obtain an access token for the ERP API; this shell uses the
 * development login until the app registration exists.
 */
let token: string | null = sessionStorage.getItem('erp.token');
let companyId: string | null = sessionStorage.getItem('erp.company');

export function setSession(t: string | null, c: string | null) {
  token = t;
  companyId = c;
  if (t) sessionStorage.setItem('erp.token', t);
  else sessionStorage.removeItem('erp.token');
  if (c) sessionStorage.setItem('erp.company', c);
  else sessionStorage.removeItem('erp.company');
}

export function session() {
  return { token, companyId };
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (companyId) headers.set('x-company-id', companyId);
  if (init.body && !(init.body instanceof FormData))
    headers.set('content-type', 'application/json');
  const res = await fetch(`/api/v1${path}`, { ...init, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.message ?? `Request failed (${res.status})`);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}
