import { useCallback, useEffect, useState } from 'react';
import { api, session, setSession } from './api';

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
interface InboxItem {
  id: string;
  title: string;
  document_number: string | null;
  amount: string | null;
  currency: string | null;
  step_name: string;
  initiator_name: string;
  submitted_at: string;
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!session().token) return;
    try {
      const m = await api<Me>('/auth/me');
      setMe(m);
      if (!session().companyId && m.companies[0]) setSession(session().token, m.companies[0].id);
    } catch (e) {
      setSession(null, null);
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!me) return <SignIn onSignedIn={load} error={error} />;

  const company = me.companies.find((c) => c.id === session().companyId) ?? me.companies[0];
  return (
    <div className="shell">
      <header>
        <strong>SHASHAT ERP</strong>
        <select
          value={company?.id}
          onChange={(e) => {
            setSession(session().token, e.target.value);
            void load();
          }}
        >
          {me.companies.map((c) => (
            <option key={c.id} value={c.id}>
              {c.code}
            </option>
          ))}
        </select>
        <span className="grow" />
        <span>{me.user.displayName}</span>
        <button
          onClick={() => {
            setSession(null, null);
            setMe(null);
          }}
        >
          Sign out
        </button>
      </header>
      <main>
        {company?.permissions.includes('approvals.requests.act') ? (
          <Inbox key={company.id} />
        ) : (
          <p>Welcome. Modules arrive in the next phases.</p>
        )}
      </main>
    </div>
  );
}

function SignIn({ onSignedIn, error }: { onSignedIn: () => void; error: string | null }) {
  const [email, setEmail] = useState('admin@shashat.local');
  const [message, setMessage] = useState(error);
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
          setSession(accessToken, null);
          onSignedIn();
        } catch (err) {
          setMessage((err as Error).message);
        }
      }}
    >
      <h1>SHASHAT ERP</h1>
      <p>Development sign-in. Production uses your Microsoft 365 account.</p>
      <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" required />
      <button type="submit">Sign in</button>
      {message && <p className="error">{message}</p>}
    </form>
  );
}

function Inbox() {
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    api<InboxItem[]>('/approvals/inbox').then(setItems, (e) => setError(e.message));
  }, []);
  useEffect(refresh, [refresh]);

  const act = async (id: string, action: 'approve' | 'reject' | 'return') => {
    const comment = action === 'approve' ? null : window.prompt('Comment (required)');
    if (action !== 'approve' && !comment) return;
    try {
      await api(`/approvals/requests/${id}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ comment }),
      });
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <section>
      <h2>Waiting for my approval</h2>
      {error && <p className="error">{error}</p>}
      {items?.length === 0 && <p>Nothing waiting for you.</p>}
      <table>
        <tbody>
          {items?.map((r) => (
            <tr key={r.id}>
              <td>
                <strong>{r.title}</strong>
                <div className="muted">
                  {r.document_number} · {r.step_name} · from {r.initiator_name}
                </div>
              </td>
              <td className="num">
                {r.amount
                  ? `${r.currency ?? ''} ${Number(r.amount).toLocaleString('en-AE', { minimumFractionDigits: 2 })}`
                  : ''}
              </td>
              <td className="actions">
                <button onClick={() => act(r.id, 'approve')}>Approve</button>
                <button onClick={() => act(r.id, 'return')}>Return</button>
                <button onClick={() => act(r.id, 'reject')}>Reject</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
