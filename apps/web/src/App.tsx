import { useCallback, useEffect, useState } from 'react';
import { api, currentCompany, hasToken, setCompany, setDevToken } from './api';
import {
  loadSignInConfig,
  signInWithMicrosoft,
  signOutOfMicrosoft,
  type SignInConfig,
} from './auth';
import { Inbox } from './Inbox';
import { Policies } from './Policies';

interface Company {
  id: string;
  code: string;
  legal_name: string;
  permissions: string[];
}
interface Me {
  user: { id: string; email: string; displayName: string };
  companies: Company[];
}
type Page = 'inbox' | 'policies';

export function App() {
  const [signIn, setSignIn] = useState<SignInConfig | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<Page>('inbox');

  const load = useCallback(async () => {
    if (!(await hasToken())) return;
    try {
      const m = await api<Me>('/auth/me');
      if (!m.companies.some((c) => c.id === currentCompany()))
        setCompany(m.companies[0]?.id ?? null);
      setMe(m);
    } catch (e) {
      setDevToken(null);
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    loadSignInConfig().then(
      (c) => {
        setSignIn(c);
        void load();
      },
      (e) => setError(e.message),
    );
  }, [load]);

  if (!signIn) return <p className="signin">{error ?? 'Loading…'}</p>;
  if (!me) return <SignIn config={signIn} onSignedIn={load} error={error} />;

  const company = me.companies.find((c) => c.id === currentCompany()) ?? me.companies[0];
  const can = (p: string) => !!company?.permissions.includes(p);
  return (
    <div className="shell">
      <header>
        <strong>SHASHAT ERP</strong>
        <select
          value={company?.id}
          onChange={(e) => {
            setCompany(e.target.value);
            void load();
          }}
        >
          {me.companies.map((c) => (
            <option key={c.id} value={c.id}>
              {c.code}
            </option>
          ))}
        </select>
        <nav>
          {can('approvals.requests.act') && (
            <button className={page === 'inbox' ? 'active' : ''} onClick={() => setPage('inbox')}>
              My approvals
            </button>
          )}
          {can('approvals.policies.read') && (
            <button
              className={page === 'policies' ? 'active' : ''}
              onClick={() => setPage('policies')}
            >
              Approval rules
            </button>
          )}
        </nav>
        <span className="grow" />
        <span>{me.user.displayName}</span>
        <button
          onClick={() => {
            setDevToken(null);
            setMe(null);
            if (signIn.mode === 'entra') void signOutOfMicrosoft();
          }}
        >
          Sign out
        </button>
      </header>
      <main key={company?.id}>
        {page === 'policies' && can('approvals.policies.read') ? (
          <Policies canEdit={can('approvals.policies.manage')} />
        ) : can('approvals.requests.act') ? (
          <Inbox />
        ) : (
          <p>Welcome. Modules arrive in the next phases.</p>
        )}
      </main>
    </div>
  );
}

function SignIn({
  config,
  onSignedIn,
  error,
}: {
  config: SignInConfig;
  onSignedIn: () => void;
  error: string | null;
}) {
  const [email, setEmail] = useState('admin@shashat.local');
  const [message, setMessage] = useState(error);

  if (config.mode === 'entra') {
    return (
      <div className="signin">
        <h1>SHASHAT ERP</h1>
        <button onClick={() => void signInWithMicrosoft()}>Sign in with Microsoft 365</button>
        {message && <p className="error">{message}</p>}
      </div>
    );
  }
  return (
    <form
      className="signin"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          const { accessToken } = await api<{ accessToken: string }>('/auth/dev-login', {
            method: 'POST',
            body: JSON.stringify({ email }),
          });
          setDevToken(accessToken);
          onSignedIn();
        } catch (err) {
          setMessage((err as Error).message);
        }
      }}
    >
      <h1>SHASHAT ERP</h1>
      <p>Development sign-in. Set AUTH_MODE=entra on the server to use Microsoft 365.</p>
      <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" required />
      <button type="submit">Sign in</button>
      {message && <p className="error">{message}</p>}
    </form>
  );
}
