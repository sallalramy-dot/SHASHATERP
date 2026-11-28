import {
  InteractionRequiredAuthError,
  PublicClientApplication,
  type AccountInfo,
} from '@azure/msal-browser';

/**
 * Sign-in settings come from the API (GET /auth/config), which reads them
 * from server configuration. Switching to Microsoft 365 sign-in, or moving
 * to another tenant or app registration, is a settings change on the server
 * with no rebuild of the web app.
 */
export type SignInConfig =
  | { mode: 'dev' }
  | {
      mode: 'entra';
      entra: { tenantId: string; clientId: string; authority: string; scopes: string[] };
    };

let msal: PublicClientApplication | null = null;
let scopes: string[] = [];

export async function loadSignInConfig(): Promise<SignInConfig> {
  const res = await fetch('/api/v1/auth/config');
  if (!res.ok) throw new Error('Could not load sign-in settings');
  const config = (await res.json()) as SignInConfig;
  if (config.mode === 'entra') {
    msal = new PublicClientApplication({
      auth: {
        clientId: config.entra.clientId,
        authority: config.entra.authority,
        redirectUri: window.location.origin,
      },
      cache: { cacheLocation: 'sessionStorage' },
    });
    await msal.initialize();
    const result = await msal.handleRedirectPromise();
    if (result?.account) msal.setActiveAccount(result.account);
    else if (!msal.getActiveAccount() && msal.getAllAccounts()[0])
      msal.setActiveAccount(msal.getAllAccounts()[0]);
    scopes = config.entra.scopes;
  }
  return config;
}

export function microsoftAccount(): AccountInfo | null {
  return msal?.getActiveAccount() ?? null;
}

export function signInWithMicrosoft() {
  return msal!.loginRedirect({ scopes });
}

export function signOutOfMicrosoft() {
  return msal?.logoutRedirect({ postLogoutRedirectUri: window.location.origin });
}

/** Access token for the API; MSAL caches and refreshes it. */
export async function microsoftToken(): Promise<string | null> {
  const account = microsoftAccount();
  if (!msal || !account) return null;
  try {
    return (await msal.acquireTokenSilent({ scopes, account })).accessToken;
  } catch (err) {
    if (err instanceof InteractionRequiredAuthError) {
      await msal.acquireTokenRedirect({ scopes, account });
      return null;
    }
    throw err;
  }
}
