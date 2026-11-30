import { useState } from 'react';
import { Link, date, labelOf, money, openPdf, useApi } from './ui';

interface LegacyDoc {
  id: string;
  document_type: string;
  number: string;
  document_date: string | null;
  customer_id: string | null;
  supplier_id: string | null;
  customer_name: string | null;
  supplier_name: string | null;
  party_name: string | null;
  project_ref: string | null;
  currency: string;
  total_amount: string | null;
  source_path: string;
  data: Record<string, unknown>;
}

const text = (v: unknown) => (typeof v === 'string' && v ? v : null);

/**
 * Documents from before the ERP (quotes, POs and invoices kept in OneDrive),
 * shown under the live list or on a customer, supplier or project page. They
 * are read-only: they never post to the ledger, VAT or stock.
 */
export function LegacyHistory({
  type,
  customerId,
  supplierId,
  search,
  title = 'Before the ERP',
}: {
  type?: string;
  customerId?: string;
  supplierId?: string;
  search?: string;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const qs = new URLSearchParams();
  if (type) qs.set('type', type);
  if (customerId) qs.set('customerId', customerId);
  if (supplierId) qs.set('supplierId', supplierId);
  const term = (filter.trim().length > 1 ? filter : (search ?? '')).trim();
  if (term) qs.set('search', term);
  const docs = useApi<LegacyDoc[]>(`/migration/history?${qs}`);
  // No access, or nothing migrated yet: show nothing rather than an error.
  if (docs.error || !docs.data || (docs.data.length === 0 && !filter)) return null;
  return (
    <section className="legacy">
      <div className="toolbar">
        <button className="link" onClick={() => setOpen(!open)}>
          <strong>
            {open ? '▾' : '▸'} {title} · {docs.data.length}
            {docs.data.length === 500 ? '+' : ''} legacy documents
          </strong>
        </button>
        {open && (
          <input
            placeholder="Search number, party or project"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        )}
      </div>
      {open && (
        <>
          <p className="muted">
            Imported from OneDrive. Read-only: they do not post to the ledger, VAT or stock.
          </p>
          <table>
            <thead>
              <tr>
                <th>Number</th>
                {!type && <th>Type</th>}
                <th>Date</th>
                <th>Party</th>
                <th>Project</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {docs.data.map((d) => (
                <tr key={d.id}>
                  <td>
                    <strong>{d.number}</strong> <span className="tag">Legacy</span>
                    <div className="muted">
                      <OpenFile path={`/migration/history/${d.id}/file`} /> {d.source_path}
                    </div>
                    {text(d.data.review_flags) && (
                      <div className="flag">{text(d.data.review_flags)}</div>
                    )}
                  </td>
                  {!type && <td>{labelOf(d.document_type)}</td>}
                  <td>{date(d.document_date)}</td>
                  <td>
                    {d.customer_id ? (
                      <Link to={`/customers/${d.customer_id}`}>{d.customer_name}</Link>
                    ) : d.supplier_id ? (
                      <Link to={`/suppliers/${d.supplier_id}`}>{d.supplier_name}</Link>
                    ) : (
                      (d.party_name ?? '')
                    )}
                  </td>
                  <td>
                    {d.project_ref && (
                      <button className="link" onClick={() => setFilter(d.project_ref!)}>
                        {d.project_ref}
                      </button>
                    )}
                    <div className="muted">
                      {text(d.data.linked_project) ?? text(d.data.title) ?? text(d.data.project)}
                    </div>
                  </td>
                  <td className="num">{money(d.total_amount, d.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

/** Opens the original PDF or spreadsheet from the source folder. */
export function OpenFile({ path }: { path: string }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        className="link"
        title={error ?? 'Open the original file'}
        onClick={(e) => {
          e.stopPropagation();
          openPdf(path).then(
            () => setError(null),
            (err: Error) => setError(err.message),
          );
        }}
      >
        Open file
      </button>
      {error && <span className="error"> {error}</span>}
    </>
  );
}
