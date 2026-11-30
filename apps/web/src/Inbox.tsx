import { api, currentUserId } from './api';
import { Delegations } from './Controls';
import { DataTable, type Column } from './DataTable';
import { ask, toast } from './feedback';
import { t } from './i18n';
import { go, money, useApi } from './ui';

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

const TYPE_LABEL: Record<string, string> = {
  quotation: 'Quotation',
  bom: 'Bill of material',
  purchase_requisition: 'Purchase requisition',
  purchase_order: 'Purchase order',
  stock_adjustment: 'Stock adjustment',
  project_budget: 'Project budget',
  journal_entry: 'Journal',
  payment_voucher: 'Payment',
  credit_note: 'Credit note',
};

const age = (iso: string) => {
  const h = Math.max(0, (Date.now() - new Date(iso).getTime()) / 36e5);
  if (h < 1) return t('just now');
  if (h < 24) return t('{n} h ago', { n: Math.floor(h) });
  return t('{n} d ago', { n: Math.floor(h / 24) });
};

/**
 * Approvals waiting for me. Approve one at a time from the row, or select
 * several and approve them together. Each approval still goes through the
 * engine one by one, so every control (revision binding, one level per
 * person) applies and each gets its own audit entry.
 */
export function Inbox() {
  const { data, error, reload } = useApi<InboxItem[]>('/approvals/inbox');

  const act = async (items: InboxItem[], action: 'approve' | 'reject' | 'return') => {
    let comment: string | null = null;
    if (action !== 'approve') {
      comment = await ask(action === 'reject' ? t('Reject') : t('Return for changes'), {
        label: t('Comment'),
        required: true,
        multiline: true,
        confirm: action === 'reject' ? t('Reject') : t('Return'),
        body:
          items.length > 1
            ? t('The same comment goes on all {n} documents.', { n: items.length })
            : items[0]?.title,
      });
      if (!comment) return;
    }
    let ok = 0;
    const failed: string[] = [];
    for (const r of items) {
      try {
        await api(`/approvals/requests/${r.id}/${action}`, {
          method: 'POST',
          body: JSON.stringify({ comment }),
        });
        ok++;
      } catch (e) {
        failed.push(`${r.document_number ?? r.title}: ${(e as Error).message}`);
      }
    }
    await reload();
    if (failed.length) toast(failed.join(' · '), 'bad');
    const verb =
      action === 'approve' ? t('approved') : action === 'reject' ? t('rejected') : t('returned');
    return ok ? `${ok} ${verb}` : undefined;
  };

  const columns: Column<InboxItem>[] = [
    {
      key: 'title',
      label: t('Document'),
      value: (r) => r.title,
      render: (r) => (
        <>
          <strong>{r.title}</strong>
          <div className="muted">
            {r.document_number} · {r.step_name}
          </div>
        </>
      ),
    },
    {
      key: 'type',
      label: t('Type'),
      value: (r) => t(TYPE_LABEL[r.document_type] ?? r.document_type),
      facet: true,
    },
    { key: 'from', label: t('From'), value: (r) => r.initiator_name, facet: true },
    {
      key: 'waiting',
      label: t('Waiting'),
      value: (r) => r.submitted_at,
      kind: 'date',
      render: (r) => <span className="muted">{age(r.submitted_at)}</span>,
    },
    {
      key: 'amount',
      label: t('Amount'),
      value: (r) => r.amount,
      kind: 'money',
      render: (r) => (r.amount ? money(r.amount, r.currency ?? undefined) : ''),
    },
    {
      key: 'act',
      label: '',
      value: () => '',
      render: (r) => (
        <span className="row-actions">
          <button
            className="success sm-text"
            onClick={() => act([r], 'approve').then((m) => m && toast(m))}
          >
            {t('Approve')}
          </button>
          <button className="sm-text" onClick={() => act([r], 'return').then((m) => m && toast(m))}>
            {t('Return')}
          </button>
          <button
            className="danger sm-text"
            onClick={() => act([r], 'reject').then((m) => m && toast(m))}
          >
            {t('Reject')}
          </button>
        </span>
      ),
    },
  ];

  return (
    <DataTable
      listKey="inbox"
      title={t('Waiting for my approval')}
      rows={data}
      error={error}
      columns={columns}
      rowKey={(r) => r.id}
      onOpen={(r) =>
        DOCUMENT_LINK[r.document_type] && go(`${DOCUMENT_LINK[r.document_type]}/${r.document_id}`)
      }
      userId={currentUserId() ?? undefined}
      presets={[{ name: 'By type', state: { group: 'type' } }]}
      intro={<Delegations />}
      empty={t('Nothing waiting for you. Nice work.')}
      bulk={[
        { label: t('Approve selected'), tone: 'primary', run: (rows) => act(rows, 'approve') },
        { label: t('Return selected'), run: (rows) => act(rows, 'return') },
        { label: t('Reject selected'), tone: 'danger', run: (rows) => act(rows, 'reject') },
      ]}
    />
  );
}
