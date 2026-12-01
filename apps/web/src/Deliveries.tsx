import { useRef } from 'react';
import { api, can } from './api';
import { EmailButton } from './EmailDocument';
import { ask, toast } from './feedback';
import { t } from './i18n';
import { Card, ErrorText, date, openPdf, useAction, useApi } from './ui';

export interface GoodsIssueRow {
  id: string;
  number: string;
  posted_at: string;
  posted_by_name: string | null;
  sales_order_id: string | null;
  sales_order_number: string | null;
  project_reference: string | null;
  issued_to: string | null;
  delivery_address: string | null;
  received_by_name: string | null;
  received_on: string | null;
  pod_document_id: string | null;
}

const todayInUae = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());

/**
 * Delivery Note buttons for one goods issue: open the PDF, email it to the
 * customer, and file the signed copy (proof of delivery) with who received it.
 */
export function DeliveryActions({
  issue,
  onChange,
}: {
  issue: GoodsIssueRow;
  onChange?: () => void;
}) {
  const action = useAction();
  const file = useRef<HTMLInputElement>(null);
  const canMove = can('inventory.movements.manage');
  const upload = (f: File) =>
    action.run(async () => {
      const receivedBy = await ask(t('Who received the goods?'), {
        label: t('Name of the person who signed'),
        required: true,
        initial: issue.received_by_name ?? '',
      });
      if (!receivedBy) return;
      const receivedOn = await ask(t('Date received'), {
        label: t('Date (YYYY-MM-DD)'),
        required: true,
        initial: issue.received_on ?? todayInUae(),
      });
      if (!receivedOn) return;
      const form = new FormData();
      form.append('file', f);
      form.append('receivedByName', receivedBy);
      form.append('receivedOn', receivedOn);
      await api(`/goods-issues/${issue.id}/proof-of-delivery`, { method: 'POST', body: form });
      toast(t('Signed delivery note filed'));
      onChange?.();
    });
  return (
    <span className="buttons inline" onClick={(e) => e.stopPropagation()}>
      <button
        onClick={() => action.run(() => openPdf(`/goods-issues/${issue.id}/delivery-note`))}
        disabled={action.busy}
      >
        {t('Delivery note')}
      </button>
      {issue.sales_order_id && canMove && (
        <EmailButton type="goods_issue" id={issue.id} onSent={onChange} />
      )}
      {issue.pod_document_id && (
        <button
          onClick={() => action.run(() => openPdf(`/documents/${issue.pod_document_id}/content`))}
          disabled={action.busy}
        >
          {t('Signed copy')}
        </button>
      )}
      {canMove && can('documents.upload') && (
        <>
          <input
            ref={file}
            type="file"
            accept="application/pdf,image/*"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void upload(f);
            }}
          />
          <button onClick={() => file.current?.click()} disabled={action.busy}>
            {issue.pod_document_id ? t('Replace signed copy') : t('Upload signed copy')}
          </button>
        </>
      )}
      <ErrorText error={action.error} />
    </span>
  );
}

/** "Received by Ali on 01/12/2026", or "Awaiting signature". */
export function DeliveryStatus({ issue }: { issue: GoodsIssueRow }) {
  return issue.received_by_name ? (
    <span className="status status-approved">
      {t('Received by {name} on {date}', {
        name: issue.received_by_name,
        date: date(issue.received_on),
      })}
    </span>
  ) : (
    <span className="status status-pending_approval">{t('Awaiting signature')}</span>
  );
}

/** The deliveries of a sales order, each with its Delivery Note. */
export function SalesOrderDeliveries({ salesOrderId }: { salesOrderId: string }) {
  const { data, error, reload } = useApi<GoodsIssueRow[]>(
    can('inventory.stock.read') ? `/goods-issues?salesOrderId=${salesOrderId}` : null,
  );
  if (!can('inventory.stock.read')) return null;
  return (
    <Card title={t('Deliveries')}>
      <ErrorText error={error} />
      {data && !data.length && (
        <p className="muted">
          {t('Nothing delivered yet. Stores post deliveries in Stock → Issue.')}
        </p>
      )}
      {!!data?.length && (
        <div className="scroll">
          <table>
            <tbody>
              {data.map((g) => (
                <tr key={g.id}>
                  <td>
                    <strong>{g.number}</strong>
                  </td>
                  <td>{date(g.posted_at)}</td>
                  <td>
                    <DeliveryStatus issue={g} />
                  </td>
                  <td>
                    <DeliveryActions issue={g} onChange={() => void reload()} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
