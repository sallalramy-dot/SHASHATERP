import { Fragment, useState } from 'react';
import { date, go, money, Status, useApi } from './ui';

interface Lead {
  source: 'legacy' | 'crm' | 'tender';
  id: string;
  number: string;
  date: string | null;
  customer: string | null;
  title: string | null;
  value: number;
  currency: string;
  outcome: 'won' | 'active' | 'lost';
  basis: string;
  bids?: number;
}

type Pick = { year: string; outcome: Lead['outcome'] | 'all' } | null;
const OUTCOMES = ['won', 'active', 'lost'] as const;

/**
 * Leads per year, split into won, still active and lost: the quotations from
 * before the ERP and the CRM opportunities since. Click a figure to list them.
 */
export function LeadsByYear() {
  const { data } = useApi<Lead[]>('/migration/history/leads');
  const [pick, setPick] = useState<Pick>(null);
  if (!data?.length) return null;
  const yearOf = (l: Lead) => l.date?.slice(0, 4) ?? 'No date';
  const years = [...new Set(data.map(yearOf))].sort().reverse();
  const sum = (ls: Lead[]) => ({
    n: ls.length,
    // Values in AED only; other currencies are counted, not added.
    v: ls.filter((l) => l.currency === 'AED').reduce((s, l) => s + l.value, 0),
  });
  const cell = (year: string, outcome: Lead['outcome'] | 'all') => {
    const ls = data.filter(
      (l) => yearOf(l) === year && (outcome === 'all' || l.outcome === outcome),
    );
    const { n, v } = sum(ls);
    const on = pick?.year === year && pick.outcome === outcome;
    return (
      <td className="num">
        {n ? (
          <button
            className={`link${on ? ' active' : ''}`}
            onClick={() => setPick(on ? null : { year, outcome })}
          >
            {n}
          </button>
        ) : (
          <span className="muted">0</span>
        )}
        {v > 0 && <div className="muted">{money(v)}</div>}
      </td>
    );
  };
  const listed = pick
    ? data.filter(
        (l) => yearOf(l) === pick.year && (pick.outcome === 'all' || l.outcome === pick.outcome),
      )
    : [];
  return (
    <section className="card wide legacy-leads">
      <div className="card-head">
        <h3 className="grow">Leads by year</h3>
        <span className="muted">
          Quotes before the ERP and pipeline opportunities · AED · click a number to list them
        </span>
      </div>
      <table>
        <thead>
          <tr>
            <th>Year</th>
            <th className="num">Leads</th>
            <th className="num">Won</th>
            <th className="num">Still active</th>
            <th className="num">Lost</th>
            <th className="num">Win rate</th>
          </tr>
        </thead>
        <tbody>
          {years.map((y) => {
            const ls = data.filter((l) => yearOf(l) === y);
            const won = ls.filter((l) => l.outcome === 'won').length;
            const closed = won + ls.filter((l) => l.outcome === 'lost').length;
            return (
              <tr key={y}>
                <td>
                  <strong>{y}</strong>
                </td>
                {cell(y, 'all')}
                {OUTCOMES.map((o) => (
                  <Fragment key={o}>{cell(y, o)}</Fragment>
                ))}
                <td className="num">{closed ? `${Math.round((won / closed) * 100)}%` : '–'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted">
        A quote from before the ERP counts as won when a customer PO or invoice is on file for it,
        and as lost when it is over a year old without one. Open a quote to set its outcome by hand.
        Quotes to several integrators, or several options, for one project count once as an inquiry:
        at the winning quote, else the option marked likely, else the highest.
      </p>
      {pick && (
        <>
          <h4>
            {pick.year} · {pick.outcome === 'all' ? 'all leads' : pick.outcome} · {listed.length}
          </h4>
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Date</th>
                <th>Customer / project</th>
                <th>Outcome</th>
                <th className="num">Value</th>
              </tr>
            </thead>
            <tbody>
              {listed.map((l) => (
                <tr
                  key={l.id}
                  className="clickable"
                  onClick={() =>
                    go(
                      l.source === 'legacy'
                        ? `/legacy/${l.id}`
                        : l.source === 'tender'
                          ? `/tenders/${l.id}`
                          : `/opportunities/${l.id}`,
                    )
                  }
                >
                  <td>
                    <strong>{l.number}</strong>{' '}
                    {l.source === 'legacy' && <span className="tag">Legacy</span>}
                    {l.source === 'tender' && (
                      <span className="tag">Inquiry · {l.bids} quotes</span>
                    )}
                  </td>
                  <td>{date(l.date)}</td>
                  <td>
                    {l.customer}
                    <div className="muted">{l.title}</div>
                  </td>
                  <td>
                    <Status value={l.outcome} />
                    <div className="muted">{l.basis}</div>
                  </td>
                  <td className="num">{money(l.value, l.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
