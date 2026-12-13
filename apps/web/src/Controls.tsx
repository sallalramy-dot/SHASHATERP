import { useState } from 'react';
import { api, can, currentUserId } from './api';
import { DataTable, type Column } from './DataTable';
import { confirmAction, toast } from './feedback';
import { t } from './i18n';
import { Card, date, ErrorText, Field, money, post, useApi } from './ui';

// ---------------------------------------------------------------------------
// Exchange rates
// ---------------------------------------------------------------------------

interface Rate {
  id: string;
  currency: string;
  rate_date: string;
  rate: string;
  source: string;
  created_by_name: string | null;
}

const today = () => new Date().toISOString().slice(0, 10);

/** Exchange rates to AED by date. New documents take the latest rate on or before their date. */
export function FxRatesPage() {
  const { data, error, reload } = useApi<{
    base_currency: string;
    latest: Rate[];
    history: Rate[];
  }>('/fx-rates');
  const canManage = can('finance.settings.manage');
  const [f, setF] = useState({ currency: 'USD', rateDate: today(), rate: '' });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await post('/fx-rates', { ...f, currency: f.currency.toUpperCase() });
      toast(t('Rate saved'));
      setF({ ...f, rate: '' });
      await reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  const columns: Column<Rate>[] = [
    { key: 'currency', label: t('Currency'), value: (r) => r.currency, facet: true },
    {
      key: 'date',
      label: t('Date'),
      value: (r) => r.rate_date,
      kind: 'date',
      render: (r) => date(r.rate_date),
    },
    {
      key: 'rate',
      label: t('Rate to {base}', { base: data?.base_currency ?? 'AED' }),
      value: (r) => Number(r.rate),
      kind: 'number',
      render: (r) => Number(r.rate).toString(),
    },
    { key: 'source', label: t('Source'), value: (r) => r.source, facet: true },
    { key: 'by', label: t('Entered by'), value: (r) => r.created_by_name ?? '' },
  ];
  return (
    <DataTable
      listKey="fx-rates"
      title={t('Exchange rates')}
      rows={data?.history ?? null}
      error={error}
      columns={columns}
      rowKey={(r) => r.id}
      userId={currentUserId() ?? undefined}
      intro={
        <>
          {data && (
            <div className="kpi-row">
              {data.latest.map((r) => (
                <div key={r.currency} className="kpi">
                  <span className="muted">
                    1 {r.currency} = {data.base_currency}
                  </span>
                  <b>{Number(r.rate)}</b>
                  <span className="muted small">{t('since {d}', { d: date(r.rate_date) })}</span>
                </div>
              ))}
              {!data.latest.length && (
                <p className="muted">
                  {t(
                    'No dated rates yet. Documents use the rates under Quotation defaults until you add one.',
                  )}
                </p>
              )}
            </div>
          )}
          {canManage && (
            <Card title={t('Add or correct a rate')}>
              <div className="form inline">
                <Field label={t('Currency')}>
                  <input
                    value={f.currency}
                    maxLength={3}
                    onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })}
                  />
                </Field>
                <Field label={t('Date')}>
                  <input
                    type="date"
                    max={today()}
                    value={f.rateDate}
                    onChange={(e) => setF({ ...f, rateDate: e.target.value })}
                  />
                </Field>
                <Field label={t('Rate to AED')}>
                  <input
                    inputMode="decimal"
                    placeholder="3.6725"
                    value={f.rate}
                    onChange={(e) => setF({ ...f, rate: e.target.value })}
                  />
                </Field>
                <button className="primary" disabled={busy || !f.rate} onClick={save}>
                  {t('Save rate')}
                </button>
              </div>
              <p className="muted small">
                {t(
                  'Quotations, purchase orders, bills, invoices and payments take the latest rate on or before their date. A rate entered again for the same day replaces it; both are in the audit trail.',
                )}
              </p>
            </Card>
          )}
        </>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Customer credit
// ---------------------------------------------------------------------------

interface Credit {
  base_currency: string;
  status: string;
  credit_limit: string | null;
  open_receivables: string;
  overdue_amount: string;
  overdue_days_allowed: number;
  exposure: string;
  available: string | null;
  blocked: boolean;
  reasons: string[];
  releases: {
    id: string;
    max_amount: string;
    reason: string;
    expires_at: string;
    released_at: string;
    used_at: string | null;
    revoked_at: string | null;
    covers_overdue: boolean;
    released_by_name: string;
  }[];
}

/** Credit position on the customer page, with credit releases for finance. */
export function CustomerCredit({ customerId }: { customerId: string }) {
  const { data, error, reload } = useApi<Credit>(
    can('sales.orders.read') ? `/customers/${customerId}/credit` : null,
  );
  const canRelease = can('sales.credit.override');
  // A customer with overdue invoices is released by the Operations Director (or the CEO), not by finance alone.
  const canReleaseOverdue = can('sales.credit.release_overdue');
  const [form, setForm] = useState<{ maxAmount: string; reason: string; validDays: string } | null>(
    null,
  );
  if (!can('sales.orders.read')) return null;
  if (error) return <ErrorText error={error} />;
  if (!data) return null;
  const cur = data.base_currency;
  const used =
    data.credit_limit && Number(data.credit_limit) > 0
      ? Math.min(100, (Number(data.open_receivables) / Number(data.credit_limit)) * 100)
      : null;
  const open = data.releases.filter(
    (r) => !r.used_at && !r.revoked_at && new Date(r.expires_at) > new Date(),
  );
  const overdue = Number(data.overdue_amount) > 0;
  const mayRelease = canRelease && (!overdue || canReleaseOverdue);
  const release = async () => {
    if (!form) return;
    try {
      await post(`/customers/${customerId}/credit-releases`, {
        maxAmount: form.maxAmount,
        reason: form.reason,
        validDays: Number(form.validDays) || 7,
      });
      toast(t('Credit released for the next order'));
      setForm(null);
      await reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  const revoke = async (id: string) => {
    if (
      !(await confirmAction(t('Withdraw this credit release?'), {
        danger: true,
        confirm: t('Withdraw'),
      }))
    )
      return;
    try {
      await api(`/credit-releases/${id}`, { method: 'DELETE' });
      await reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  return (
    <Card
      title={t('Credit')}
      actions={
        data.reasons.length ? (
          <span className="status status-on_hold">{t('Orders blocked')}</span>
        ) : (
          <span className="status status-active">{t('In good standing')}</span>
        )
      }
    >
      <div className="kpi-row">
        <div className="kpi">
          <span className="muted">{t('Credit limit')}</span>
          <b>{data.credit_limit ? money(data.credit_limit, cur) : t('No limit')}</b>
        </div>
        <div className="kpi">
          <span className="muted">{t('Open receivables')}</span>
          <b>{money(data.open_receivables, cur)}</b>
        </div>
        <div className="kpi">
          <span className="muted">{t('Overdue > {n} days', { n: data.overdue_days_allowed })}</span>
          <b className={Number(data.overdue_amount) > 0 ? 'bad-text' : ''}>
            {money(data.overdue_amount, cur)}
          </b>
        </div>
        {data.available !== null && (
          <div className="kpi">
            <span className="muted">{t('Available')}</span>
            <b className={Number(data.available) < 0 ? 'bad-text' : 'ok'}>
              {money(data.available, cur)}
            </b>
          </div>
        )}
      </div>
      {used !== null && (
        <div className={`meter${used >= 90 ? ' bad' : used >= 70 ? ' warn' : ''}`}>
          <span style={{ width: `${used}%` }} />
        </div>
      )}
      {data.reasons.length > 0 && (
        <ul className="reasons">
          {data.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      {open.length > 0 && (
        <p className="muted">
          {open.map((r) => (
            <span key={r.id} className="tag">
              {t('Release up to {amount} until {d} by {who}', {
                amount: money(r.max_amount, cur),
                d: date(r.expires_at),
                who: r.released_by_name,
              })}
              {r.covers_overdue && ` · ${t('covers overdue invoices')}`}
              {canRelease && (
                <button className="link" onClick={() => revoke(r.id)}>
                  {t('Withdraw')}
                </button>
              )}
            </span>
          ))}
        </p>
      )}
      {overdue && (
        <p className="muted small">
          {t(
            'This customer has overdue invoices, so a new order needs a release by the Operations Director (or the CEO). The person who releases cannot create the order.',
          )}
        </p>
      )}
      {mayRelease && !form && (
        <div className="buttons">
          <button onClick={() => setForm({ maxAmount: '', reason: '', validDays: '7' })}>
            {t('Release credit for one order')}
          </button>
        </div>
      )}
      {form && (
        <div className="form inline">
          <Field label={t('Up to ({cur}, incl. VAT)', { cur })}>
            <input
              inputMode="decimal"
              value={form.maxAmount}
              onChange={(e) => setForm({ ...form, maxAmount: e.target.value })}
            />
          </Field>
          <Field label={t('Valid for (days)')}>
            <input
              type="number"
              min={1}
              max={30}
              value={form.validDays}
              onChange={(e) => setForm({ ...form, validDays: e.target.value })}
            />
          </Field>
          <Field label={t('Reason')} wide>
            <input
              value={form.reason}
              onChange={(e) => setForm({ ...form, reason: e.target.value })}
            />
          </Field>
          <button
            className="primary"
            disabled={!form.maxAmount || form.reason.trim().length < 3}
            onClick={release}
          >
            {t('Release')}
          </button>
          <button onClick={() => setForm(null)}>{t('Cancel')}</button>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Approval delegation
// ---------------------------------------------------------------------------

interface Delegation {
  id: string;
  from_user_id: string;
  to_user_id: string;
  from_user_name: string;
  to_user_name: string;
  starts_at: string;
  ends_at: string;
  reason: string | null;
  revoked_at: string | null;
}

/** Hand my approvals to a colleague while I am away. */
export function Delegations() {
  const me = currentUserId();
  const { data, reload } = useApi<Delegation[]>('/approvals/delegations');
  const people = useApi<{ id: string; display_name: string }[]>('/directory/users').data;
  const [form, setForm] = useState<{
    to: string;
    from: string;
    until: string;
    reason: string;
  } | null>(null);
  const canManage = can('approvals.delegations.manage');
  const now = new Date();
  const active = (data ?? []).filter((d) => !d.revoked_at && new Date(d.ends_at) > now);
  const save = async () => {
    if (!form) return;
    try {
      await post('/approvals/delegations', {
        toUserId: form.to,
        startsAt: new Date(`${form.from}T00:00:00`).toISOString(),
        endsAt: new Date(`${form.until}T23:59:59`).toISOString(),
        reason: form.reason || null,
      });
      toast(t('Your approvals go to your delegate during those dates'));
      setForm(null);
      await reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  const revoke = async (id: string) => {
    try {
      await api(`/approvals/delegations/${id}`, { method: 'DELETE' });
      toast(t('Delegation ended'));
      await reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  if (!canManage && !active.length) return null;
  return (
    <Card
      title={t('Away?')}
      actions={
        canManage &&
        !form && (
          <button
            onClick={() =>
              setForm({ to: '', from: today(), until: today(), reason: t('Annual leave') })
            }
          >
            {t('Hand over my approvals')}
          </button>
        )
      }
    >
      {active.length === 0 && !form && (
        <p className="muted">
          {t(
            'Going on leave? Hand your approvals to a colleague for those dates. They act in your place, the trail shows it, and it ends by itself.',
          )}
        </p>
      )}
      {active.map((d) => (
        <div key={d.id} className="delegation">
          <span>
            {d.from_user_id === me
              ? t('{name} approves for you', { name: d.to_user_name })
              : t('You approve for {name}', { name: d.from_user_name })}{' '}
            <span className="muted">
              {date(d.starts_at)} – {date(d.ends_at)}
              {d.reason && ` · ${d.reason}`}
            </span>
          </span>
          {d.from_user_id === me && (
            <button className="link" onClick={() => revoke(d.id)}>
              {t('End now')}
            </button>
          )}
        </div>
      ))}
      {form && (
        <div className="form inline">
          <Field label={t('Colleague')}>
            <select value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })}>
              <option value="">{t('Choose…')}</option>
              {people
                ?.filter((p) => p.id !== me)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.display_name}
                  </option>
                ))}
            </select>
          </Field>
          <Field label={t('From')}>
            <input
              type="date"
              value={form.from}
              onChange={(e) => setForm({ ...form, from: e.target.value })}
            />
          </Field>
          <Field label={t('Until')}>
            <input
              type="date"
              min={form.from}
              value={form.until}
              onChange={(e) => setForm({ ...form, until: e.target.value })}
            />
          </Field>
          <Field label={t('Reason')}>
            <input
              value={form.reason}
              onChange={(e) => setForm({ ...form, reason: e.target.value })}
            />
          </Field>
          <button className="primary" disabled={!form.to} onClick={save}>
            {t('Hand over')}
          </button>
          <button onClick={() => setForm(null)}>{t('Cancel')}</button>
        </div>
      )}
    </Card>
  );
}
