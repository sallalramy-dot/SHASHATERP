import { microsoftToken } from './auth';

/**
 * Thin API client. With Microsoft 365 sign-in the token comes from MSAL;
 * in development from the dev login. The company comes from the switcher.
 */
let devToken: string | null = sessionStorage.getItem('erp.token');
let companyId: string | null = sessionStorage.getItem('erp.company');

export function setDevToken(t: string | null) {
  devToken = t;
  if (t) sessionStorage.setItem('erp.token', t);
  else sessionStorage.removeItem('erp.token');
}

export function setCompany(c: string | null) {
  companyId = c;
  if (c) sessionStorage.setItem('erp.company', c);
  else sessionStorage.removeItem('erp.company');
}

export function currentCompany() {
  return companyId;
}

export async function hasToken() {
  return !!(devToken ?? (await microsoftToken()));
}

/** Authorization and company headers for a request to the API. */
export async function authHeaders(init?: HeadersInit): Promise<Headers> {
  const headers = new Headers(init);
  const token = devToken ?? (await microsoftToken());
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (companyId) headers.set('x-company-id', companyId);
  return headers;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = await authHeaders(init.headers);
  if (init.body && !(init.body instanceof FormData))
    headers.set('content-type', 'application/json');
  const res = await fetch(`/api/v1${path}`, { ...init, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const detail = Array.isArray(body.issues)
      ? `: ${body.issues.map((i: { path: string; message: string }) => `${i.path} ${i.message}`).join('; ')}`
      : '';
    throw new Error((body.message ?? `Request failed (${res.status})`) + detail);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

let meId: string | null = null;
/** The signed-in user's id (set by the app after sign-in). */
export function setCurrentUserId(id: string | null) {
  meId = id;
}
export function currentUserId() {
  return meId;
}

let perms = new Set<string>();
/** Permissions of the signed-in user in the current company (set by the app). */
export function setPermissions(list: string[]) {
  perms = new Set(list);
}
export function can(permission: string) {
  return perms.has(permission);
}
