import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { Icon } from './icons';
import { t } from './i18n';
import { go } from './ui';

interface Command {
  path: string;
  label: string;
  where: string;
}
interface Hit {
  kind: string;
  id: string;
  title: string;
  subtitle: string | null;
  path: string;
}

/**
 * Ctrl K: jump to a page or open a record. Record search goes through the
 * API, which only returns what the signed-in user may read. This is also the
 * place a future assistant would open from.
 */
export function CommandBar({
  commands,
  onClose,
}: {
  commands: Command[];
  can: (p: string) => boolean;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setHits([]);
      return;
    }
    setBusy(true);
    const timer = setTimeout(() => {
      api<Hit[]>(`/home/search?q=${encodeURIComponent(term)}`)
        .then(setHits, () => setHits([]))
        .finally(() => setBusy(false));
    }, 200);
    return () => clearTimeout(timer);
  }, [q]);

  const pages = useMemo(() => {
    const term = q.trim().toLowerCase();
    return commands
      .filter((c) => !term || `${c.label} ${c.where}`.toLowerCase().includes(term))
      .slice(0, term ? 6 : 12);
  }, [commands, q]);

  const items = [
    ...hits.map((h) => ({
      key: `${h.kind}:${h.id}`,
      label: h.title,
      where: h.subtitle ?? '',
      path: h.path,
      record: true,
    })),
    ...pages.map((p) => ({
      key: p.path,
      label: p.label,
      where: p.where,
      path: `/${p.path}`,
      record: false,
    })),
  ];
  useEffect(() => setSel(0), [q, hits.length]);

  const open = (path: string) => {
    go(path);
    onClose();
  };

  return (
    <div className="cmdk-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="cmdk"
        role="dialog"
        aria-modal="true"
        aria-label={t('Search or jump to a page')}
      >
        <div className="cmdk-input">
          <Icon name="search" />
          <input
            ref={input}
            value={q}
            role="combobox"
            aria-expanded="true"
            aria-controls="cmdk-list"
            aria-activedescendant={items[sel] ? `cmdk-${sel}` : undefined}
            placeholder={t('Search or jump to a page')}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSel((s) => Math.min(s + 1, items.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSel((s) => Math.max(s - 1, 0));
              } else if (e.key === 'Enter' && items[sel]) open(items[sel].path);
            }}
          />
          {busy && <span className="small">{t('Searching')}…</span>}
        </div>
        <ul id="cmdk-list" role="listbox">
          {items.length === 0 && <li className="empty">{t('No matches.')}</li>}
          {items.map((it, i) => (
            <li key={it.key}>
              <button
                id={`cmdk-${i}`}
                type="button"
                role="option"
                aria-selected={i === sel}
                onMouseEnter={() => setSel(i)}
                onClick={() => open(it.path)}
              >
                <Icon
                  name={it.record ? 'doc' : 'arrow'}
                  className={it.record ? undefined : 'flip'}
                />
                <span>{it.label}</span>
                <span className="where">{it.where}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="hint">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> {t('to move')}
          </span>
          <span>
            <kbd>Enter</kbd> {t('to open')}
          </span>
          <span>
            <kbd>Esc</kbd> {t('to close')}
          </span>
        </div>
      </div>
    </div>
  );
}
