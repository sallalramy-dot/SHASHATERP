import { useCallback, useEffect, useState } from 'react';
import { api } from './api';

interface InboxItem {
  id: string;
  title: string;
  document_type: string;
  document_id: string;
  document_number: string | null;
  amount: string | null;
  currency: string | null;
  step_name: string;
  initiator_name: string;
  submitted_at: string;
}

/** Screens that show the document behind an approval. */
const DOCUMENT_LINK: Record<string, string> = {
  quotation: '/quotations',
  bom: '/boms',
  purchase_requisition: '/purchase-requisitions',
  purchase_order: '/purchase-orders',
  stock_adjustment: '/stock-adjustments',
  project_budget: '/projects',
  journal_entry: '/journals',
  payment_voucher: '/payments',
  credit_note: '/invoices',
};

export function Inbox() {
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
                {DOCUMENT_LINK[r.document_type] ? (
                  <a href={`#${DOCUMENT_LINK[r.document_type]}/${r.document_id}`}>
                    <strong>{r.title}</strong>
                  </a>
                ) : (
                  <strong>{r.title}</strong>
                )}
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
