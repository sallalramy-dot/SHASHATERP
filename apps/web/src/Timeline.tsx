import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, currentUserId } from './api';
import { DataTable, type Column } from './DataTable';
import { confirmAction, toast } from './feedback';
import { t } from './i18n';
import { Icon } from './icons';
import { Card, date, ErrorText, go, money, post, useApi } from './ui';

/**
 * The record timeline: comments with @mentions next to the record's history
 * (created, submitted, approved, sent, ...), newest first. A mentioned
 * colleague gets a notification and sees it in Needs attention.
 */

export type TimelineEntity =
  | 'quotation'
  | 'sales_order'
  | 'opportunity'
  | 'customer'
  | 'supplier'
  | 'purchase_order'
  | 'project'
  | 'customer_invoice'
  | 'vendor_bill'
  | 'product'
  | 'service_ticket';

type Item =
  | {
      kind: 'comment';
      id: string;
      at: string;
      author_id: string;
      author_name: string;
      body: string;
      mentions: { id: string; name: string }[];
      mine: boolean;
    }
  | {
      kind: 'event';
      id: string;
      at: string;
      action: string;
      actor_name: string | null;
      step: string | null;
      note: string | null;
    };

interface Colleague {
  id: string;
  display_name: string;
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');

const when = (at: string) => {
  const d = new Date(at);
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return t('just now');
  if (mins < 60) return t('{n} min ago', { n: mins });
  if (mins < 60 * 24) return t('{n} h ago', { n: Math.round(mins / 60) });
  return `${date(at)} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
};

/** A readable sentence for an audit action, e.g. "approval.approved" → "approved". */
function describe(action: string, step: string | null) {
  const [scope, verb = ''] = action.split('.');
  const words = verb.replace(/_/g, ' ');
  if (scope === 'approval') {
    const map: Record<string, string> = {
      submitted: t('submitted it for approval'),
      auto_approved: t('submitted it; approved automatically within limits'),
      no_rule_matched: t('no approval rule step matched, so it went to a reviewer'),
      approved: t('approved'),
      rejected: t('rejected'),
      returned: t('returned it for changes'),
      cancelled: t('cancelled the approval'),
    };
    const s = map[verb] ?? words;
    return step && verb !== 'submitted' ? `${s} (${step})` : s;
  }
  if (verb === 'created') return t('created it');
  if (verb === 'updated') return t('made changes');
  return words;
}

/** Text with @Name mentions highlighted. */
function Body({ text, mentions }: { text: string; mentions: { name: string }[] }) {
  const names = mentions.map((m) => m.name).filter(Boolean);
  if (!names.length) return <>{text}</>;
  const re = new RegExp(
    `(@(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))`,
    'g',
  );
  return (
    <>
      {text.split(re).map((part, i) =>
        i % 2 === 1 ? (
          <span key={i} className="mention">
            {part}
          </span>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

export function RecordTimeline({
  entityType,
  entityId,
}: {
  entityType: TimelineEntity;
  entityId: string;
}) {
  const { data, error, reload } = useApi<Item[]>(
    `/timeline?entityType=${entityType}&entityId=${entityId}`,
  );
  const people = useApi<Colleague[]>('/directory/users');
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<Colleague[]>([]);
  const [query, setQuery] = useState<string | null>(null);
  const [hl, setHl] = useState(0);
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(true);
  const box = useRef<HTMLTextAreaElement>(null);
  // Where to put the caret after a mention is inserted (applied after render).
  const caretAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caretAt.current !== null && box.current) {
      box.current.focus();
      box.current.setSelectionRange(caretAt.current, caretAt.current);
      caretAt.current = null;
    }
  }, [text]);

  const matches = useMemo(() => {
    if (query === null) return [];
    const q = query.toLowerCase();
    return (people.data ?? [])
      .filter((p) => p.id !== currentUserId() && p.display_name.toLowerCase().includes(q))
      .slice(0, 6);
  }, [query, people.data]);

  const onType = (v: string, caret: number) => {
    setText(v);
    const m = /(^|\s)@([\p{L}\p{N}._-]{0,30})$/u.exec(v.slice(0, caret));
    setQuery(m ? m[2]! : null);
    setHl(0);
  };
  const choose = (p: Colleague) => {
    const el = box.current;
    const caret = el?.selectionStart ?? text.length;
    const before = text.slice(0, caret).replace(/@[\p{L}\p{N}._-]*$/u, `@${p.display_name} `);
    const next = before + text.slice(caret);
    setText(next);
    setPicked((list) => (list.some((x) => x.id === p.id) ? list : [...list, p]));
    setQuery(null);
    caretAt.current = before.length;
  };

  const send = async () => {
    const body = text.trim();
    if (!body) return;
    // Keep only the people still named in the text.
    const mentions = picked.filter((p) => body.includes(`@${p.display_name}`)).map((p) => p.id);
    setBusy(true);
    try {
      await post('/timeline/comments', {
        entity_type: entityType,
        entity_id: entityId,
        body,
        mentions,
      });
      setText('');
      setPicked([]);
      await reload();
      if (mentions.length)
        toast(t('Comment added; {n} colleague(s) notified', { n: mentions.length }), 'ok');
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (!(await confirmAction(t('Delete your comment?'), { confirm: t('Delete'), danger: true })))
      return;
    try {
      await api(`/timeline/comments/${id}`, { method: 'DELETE' });
      await reload();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  if (error && /permission/i.test(error)) return null;
  const items = (data ?? []).filter((i) => all || i.kind === 'comment');
  const comments = data?.filter((i) => i.kind === 'comment').length ?? 0;

  return (
    <Card
      title={
        <>
          {t('Timeline')} {comments > 0 && <span className="count-pill">{comments}</span>}
        </>
      }
      actions={
        <div className="seg">
          <button className={all ? 'on' : ''} onClick={() => setAll(true)}>
            {t('Everything')}
          </button>
          <button className={!all ? 'on' : ''} onClick={() => setAll(false)}>
            {t('Comments')}
          </button>
        </div>
      }
    >
      <ErrorText error={error} />
      <div className="composer">
        <textarea
          ref={box}
          rows={2}
          value={text}
          placeholder={t('Write a comment. Type @ to mention a colleague.')}
          aria-label={t('Comment')}
          onChange={(e) => onType(e.target.value, e.target.selectionStart)}
          onKeyDown={(e) => {
            if (matches.length) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHl((h) => (h + 1) % matches.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHl((h) => (h - 1 + matches.length) % matches.length);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                choose(matches[hl]!);
                return;
              }
              if (e.key === 'Escape') {
                setQuery(null);
                return;
              }
            }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void send();
          }}
        />
        {matches.length > 0 && (
          <ul className="mention-pop" role="listbox">
            {matches.map((p, i) => (
              <li
                key={p.id}
                role="option"
                aria-selected={i === hl}
                className={i === hl ? 'on' : ''}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(p);
                }}
              >
                <span className="avatar sm">{initials(p.display_name)}</span>
                {p.display_name}
              </li>
            ))}
          </ul>
        )}
        <div className="composer-foot">
          <span className="muted small">{t('Ctrl+Enter to send')}</span>
          <button className="primary" disabled={busy || !text.trim()} onClick={send}>
            <Icon name="chat" size={15} /> {t('Comment')}
          </button>
        </div>
      </div>
      {data && items.length === 0 && (
        <p className="muted">{all ? t('Nothing yet.') : t('No comments yet.')}</p>
      )}
      <ol className="timeline">
        {items.map((i) =>
          i.kind === 'comment' ? (
            <li key={i.id} className="tl-comment">
              <span className="avatar">{initials(i.author_name)}</span>
              <div className="tl-bubble">
                <div className="tl-head">
                  <b>{i.author_name}</b>
                  <span className="muted small">{when(i.at)}</span>
                  {i.mine && (
                    <button className="link small" onClick={() => remove(i.id)}>
                      {t('Delete')}
                    </button>
                  )}
                </div>
                <div className="pre">
                  <Body text={i.body} mentions={i.mentions} />
                </div>
              </div>
            </li>
          ) : (
            <li key={i.id} className="tl-event">
              <span className="tl-dot" />
              <div>
                <b>{i.actor_name ?? t('Someone')}</b> {describe(i.action, i.step)}
                {i.note && <span className="tl-note">“{i.note}”</span>}
                <span className="muted small"> · {when(i.at)}</span>
              </div>
            </li>
          ),
        )}
      </ol>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Needs attention (exception inbox)
// ---------------------------------------------------------------------------

interface Exception {
  id: string;
  kind: string;
  level: 'bad' | 'warn' | 'info';
  title: string;
  detail: string;
  path: string;
  amount: string | null;
  days: number | null;
  at: string | null;
}

const KIND_LABEL: Record<string, string> = {
  mention: 'Mentioned you',
  invoice_overdue: 'Overdue invoice',
  bill_overdue: 'Supplier bill past due',
  po_late: 'Late delivery',
  quote_expiring: 'Quotation expiring',
  below_reorder: 'Below reorder level',
  not_put_away: 'Waiting to be put away',
  cheque_due: 'Cheque due for deposit',
  cheque_bounced: 'Cheque bounced',
  oa_not_sent: 'Acknowledgement not sent',
  sla_breach: 'Service SLA missed',
  calibration_due: 'Calibration due',
  job_failed: 'Scheduled job failed',
};
const LEVEL_LABEL = { bad: 'Urgent', warn: 'Soon', info: 'For you' };

export function ExceptionsPage() {
  const { data, error } = useApi<Exception[]>('/exceptions');
  const counts = useMemo(() => {
    const c = { bad: 0, warn: 0, info: 0 };
    for (const e of data ?? []) c[e.level]++;
    return c;
  }, [data]);
  const columns: Column<Exception>[] = [
    {
      key: 'level',
      label: t('Priority'),
      value: (e) => t(LEVEL_LABEL[e.level]),
      facet: true,
      render: (e) => <span className={`level ${e.level}`}>{t(LEVEL_LABEL[e.level])}</span>,
    },
    {
      key: 'kind',
      label: t('What'),
      value: (e) => t(KIND_LABEL[e.kind] ?? e.kind),
      facet: true,
    },
    {
      key: 'title',
      label: t('Record'),
      value: (e) => e.title,
      render: (e) => (
        <>
          <strong>{e.title}</strong>
          <div className="muted">{e.detail}</div>
        </>
      ),
    },
    {
      key: 'amount',
      label: t('Amount (AED)'),
      value: (e) => (e.amount === null ? null : Number(e.amount)),
      kind: 'money',
      total: true,
      render: (e) => (e.amount === null ? '' : money(e.amount)),
    },
    {
      key: 'days',
      label: t('Days late'),
      value: (e) => (e.days !== null && e.days > 0 ? e.days : null),
      kind: 'number',
    },
    { key: 'at', label: t('Date'), value: (e) => e.at, kind: 'date', hidden: true },
  ];
  return (
    <DataTable
      listKey="exceptions"
      title={t('Needs attention')}
      rows={data}
      error={error}
      columns={columns}
      rowKey={(e) => e.id}
      onOpen={(e) => go(e.path)}
      userId={currentUserId() ?? undefined}
      presets={[
        { name: 'Urgent', state: { filters: { level: [t('Urgent')] } } },
        {
          name: 'Money',
          state: { filters: { kind: [t('Overdue invoice'), t('Supplier bill past due')] } },
        },
        { name: 'Mentions', state: { filters: { kind: [t('Mentioned you')] } } },
      ]}
      intro={
        data && (
          <div className="kpi-row">
            <div className={`kpi${counts.bad ? ' bad' : ''}`}>
              <span>{t('Urgent')}</span>
              <b>{counts.bad}</b>
            </div>
            <div className={`kpi${counts.warn ? ' warn' : ''}`}>
              <span>{t('Soon')}</span>
              <b>{counts.warn}</b>
            </div>
            <div className="kpi">
              <span>{t('For you')}</span>
              <b>{counts.info}</b>
            </div>
          </div>
        )
      }
      empty={t('Nothing needs attention. Well done.')}
    />
  );
}
