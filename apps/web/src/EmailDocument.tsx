import { useState } from 'react';
import { api } from './api';
import { toast } from './feedback';
import { t } from './i18n';
import { ErrorText, Field, date, useAction } from './ui';

export type OutboundType =
  | 'quotation'
  | 'sales_order'
  | 'goods_issue'
  | 'customer_invoice'
  | 'purchase_order'
  | 'customer_statement';

interface Draft {
  documentNumber: string;
  label: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  attachmentName: string;
  blocked: string | null;
  canSend: boolean;
  history: {
    id: string;
    to_addresses: string[];
    cc_addresses: string[];
    status: 'sent' | 'failed';
    error: string | null;
    sent_at: string;
    sent_by_name: string;
  }[];
}

const split = (v: string) =>
  v
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * "Email" button for a customer or supplier document. Opens a prepared email
 * (recipients from the contact, subject and message filled in, PDF attached),
 * lets the user change it, sends it and shows what was sent before.
 */
export function EmailButton({
  type,
  id,
  primary,
  label,
  onSent,
}: {
  type: OutboundType;
  id: string;
  primary?: boolean;
  label?: string;
  onSent?: () => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const action = useAction();
  const load = useAction();

  const open = () =>
    load.run(async () => {
      const d = await api<Draft>(`/outbound-email/draft?documentType=${type}&documentId=${id}`);
      setDraft(d);
      setTo(d.to.join(', '));
      setCc(d.cc.join(', '));
      setSubject(d.subject);
      setBody(d.body);
      action.setError(null);
    });
  const close = () => setDraft(null);
  const send = () =>
    action.run(async () => {
      await api('/outbound-email', {
        method: 'POST',
        body: JSON.stringify({
          documentType: type,
          documentId: id,
          to: split(to),
          cc: split(cc),
          subject,
          body,
        }),
      });
      toast(t('Email sent to {to}', { to: split(to).join(', ') }));
      close();
      onSent?.();
    });

  return (
    <>
      <button
        className={primary ? 'primary' : undefined}
        onClick={() => void open()}
        disabled={load.busy}
        title={load.error ?? undefined}
      >
        {label ?? t('Email')}
      </button>
      {load.error && !draft && <ErrorText error={load.error} />}
      {draft && (
        <div className="modal-backdrop" onMouseDown={close}>
          <form
            className="modal wide"
            role="dialog"
            aria-modal="true"
            aria-label={t('Email {doc}', { doc: `${draft.label} ${draft.documentNumber}` })}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.key === 'Escape' && close()}
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <h3>{t('Email {doc}', { doc: `${draft.label} ${draft.documentNumber}` })}</h3>
            {draft.blocked ? (
              <p className="error">{draft.blocked}</p>
            ) : (
              <>
                <Field label={t('To')} wide>
                  <input
                    value={to}
                    onChange={(e) => setTo(e.target.value)}
                    placeholder="name@company.com"
                    autoFocus
                  />
                </Field>
                {!draft.to.length && (
                  <p className="muted">
                    {t(
                      'No email address on file. Add one to the contact to fill this in next time.',
                    )}
                  </p>
                )}
                <Field label={t('Cc')} wide>
                  <input value={cc} onChange={(e) => setCc(e.target.value)} />
                </Field>
                <Field label={t('Subject')} wide>
                  <input value={subject} onChange={(e) => setSubject(e.target.value)} />
                </Field>
                <Field label={t('Message')} wide>
                  <textarea rows={8} value={body} onChange={(e) => setBody(e.target.value)} />
                </Field>
                <p className="muted">
                  {t('Attached')}: 📎 {draft.attachmentName}
                </p>
              </>
            )}
            {draft.history.length > 0 && (
              <div className="modal-body">
                <strong>{t('Sent before')}</strong>
                <ul className="plain">
                  {draft.history.map((h) => (
                    <li key={h.id}>
                      {date(h.sent_at)} · {h.sent_by_name} →{' '}
                      {[...h.to_addresses, ...h.cc_addresses].join(', ')}{' '}
                      {h.status === 'failed' && (
                        <span className="error">
                          ({t('failed')}: {h.error})
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <ErrorText error={action.error} />
            <div className="buttons end">
              <button type="button" onClick={close}>
                {t('Cancel')}
              </button>
              {!draft.blocked && draft.canSend && (
                <button
                  type="submit"
                  className="primary"
                  disabled={action.busy || !split(to).length || !subject.trim()}
                >
                  {action.busy ? t('Sending…') : t('Send')}
                </button>
              )}
            </div>
          </form>
        </div>
      )}
    </>
  );
}
