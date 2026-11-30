import { useEffect, useRef, useState, type ReactNode } from 'react';
import { t } from './i18n';

/**
 * Toasts and dialogs. Replaces window.alert/prompt/confirm, which block the
 * page, cannot be styled or translated, and look different in every browser.
 */

type Tone = 'ok' | 'bad' | 'info';
interface Toast {
  id: number;
  tone: Tone;
  text: string;
  action?: { label: string; run: () => void };
}
let toastId = 0;
const toastListeners = new Set<(t: Toast[]) => void>();
let toasts: Toast[] = [];
const emitToasts = () => toastListeners.forEach((l) => l(toasts));

export function toast(text: string, tone: Tone = 'ok', action?: Toast['action']) {
  const item = { id: ++toastId, tone, text, action };
  toasts = [...toasts.slice(-3), item];
  emitToasts();
  setTimeout(
    () => {
      toasts = toasts.filter((x) => x.id !== item.id);
      emitToasts();
    },
    tone === 'bad' ? 7000 : 4000,
  );
}

interface DialogRequest {
  title: string;
  body?: ReactNode;
  input?: { label: string; required?: boolean; multiline?: boolean; initial?: string };
  confirm: string;
  danger?: boolean;
  resolve: (v: string | null) => void;
}
let showDialog: ((d: DialogRequest) => void) | null = null;

/** Ask for text. Resolves null when cancelled. */
export function ask(
  title: string,
  opts: {
    label?: string;
    required?: boolean;
    confirm?: string;
    initial?: string;
    multiline?: boolean;
    body?: ReactNode;
  } = {},
): Promise<string | null> {
  return new Promise((resolve) =>
    showDialog?.({
      title,
      body: opts.body,
      input: {
        label: opts.label ?? title,
        required: opts.required,
        multiline: opts.multiline,
        initial: opts.initial,
      },
      confirm: opts.confirm ?? t('OK'),
      resolve,
    }),
  );
}

/** Ask yes or no. */
export function confirmAction(
  title: string,
  opts: { body?: ReactNode; confirm?: string; danger?: boolean } = {},
): Promise<boolean> {
  return new Promise((resolve) =>
    showDialog?.({
      title,
      body: opts.body,
      confirm: opts.confirm ?? t('Confirm'),
      danger: opts.danger,
      resolve: (v) => resolve(v !== null),
    }),
  );
}

/** Mount once at the root of the app. */
export function FeedbackHost() {
  const [items, setItems] = useState<Toast[]>([]);
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useEffect(() => {
    toastListeners.add(setItems);
    showDialog = (d) => {
      setValue(d.input?.initial ?? '');
      setDialog(d);
    };
    return () => {
      toastListeners.delete(setItems);
      showDialog = null;
    };
  }, []);
  useEffect(() => {
    if (dialog) setTimeout(() => inputRef.current?.focus(), 30);
  }, [dialog]);

  const close = (v: string | null) => {
    dialog?.resolve(v);
    setDialog(null);
  };
  const invalid = !!dialog?.input?.required && !value.trim();

  return (
    <>
      <div className="toasts" role="status" aria-live="polite">
        {items.map((x) => (
          <div key={x.id} className={`toast ${x.tone}`}>
            <span>{x.text}</span>
            {x.action && (
              <button className="link" onClick={x.action.run}>
                {x.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
      {dialog && (
        <div className="modal-backdrop" onMouseDown={() => close(null)}>
          <form
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={dialog.title}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.key === 'Escape' && close(null)}
            onSubmit={(e) => {
              e.preventDefault();
              if (!invalid) close(dialog.input ? value.trim() : '');
            }}
          >
            <h3>{dialog.title}</h3>
            {dialog.body && <div className="modal-body">{dialog.body}</div>}
            {dialog.input && (
              <label className="field">
                <span>
                  {dialog.input.label}
                  {dialog.input.required && ` (${t('required')})`}
                </span>
                {dialog.input.multiline ? (
                  <textarea
                    ref={inputRef}
                    rows={3}
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                  />
                ) : (
                  <input ref={inputRef} value={value} onChange={(e) => setValue(e.target.value)} />
                )}
              </label>
            )}
            <div className="buttons end">
              <button type="button" onClick={() => close(null)}>
                {t('Cancel')}
              </button>
              <button
                type="submit"
                className={dialog.danger ? 'danger-solid' : 'primary'}
                disabled={invalid}
              >
                {dialog.confirm}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
