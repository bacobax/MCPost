/** Small shared pieces. Email content only ever goes through JSX text, never HTML (SPEC §8.1). */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApiError } from './api.js';
import { italianError } from './error-messages.js';
import { Icon, type IconName } from './icons.js';
import { lang, locale, setLang, tr, useLang, type Lang } from './lang.js';

/** An error in the language of the app. Call it while rendering, so it follows a change of language. */
export const message = (err: unknown) =>
  err instanceof ApiError && lang() === 'it' ? italianError(err.code, err.message) : err instanceof Error ? err.message : tr('Qualcosa è andato storto', 'Something went wrong');

/**
 * Loads on mount and whenever `key` changes. `reload` fetches again, keeping what is shown.
 * `delay` holds the request back, so moving quickly through a list doesn't ask for every row passed.
 */
export function useLoad<T>(load: () => Promise<T>, key: string, delay = 0) {
  const [state, setState] = useState<{ key: string; data?: T; error?: unknown }>({ key });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    const start = () =>
      load().then(
        (data) => current && setState({ key, data }),
        (err: unknown) => current && setState({ key, error: err }),
      );
    const timer = delay ? window.setTimeout(start, delay) : void start();
    return () => {
      current = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [key, version]);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const fresh = state.key === key;
  return { data: fresh ? state.data : undefined, error: fresh && state.error !== undefined ? message(state.error) : undefined, reload };
}

/** Runs one action at a time and keeps its error. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error: error === undefined ? undefined : message(error), run, clear: () => setError(undefined) };
}

/** A screen that is not a list with a message beside it: a title, a sentence, and its sections. */
export function Page(props: { title: string; subtitle: string; children: ReactNode }) {
  return (
    <div className="page">
      <div className="page-inner">
        <header className="page-head">
          <div>
            <h1>{props.title}</h1>
            <p className="muted">{props.subtitle}</p>
          </div>
          {/* Phones have no sidebar to hold it. */}
          <div className="phone-only">
            <LanguageSwitch />
          </div>
        </header>
        {props.children}
      </div>
    </div>
  );
}

export function Alert({ children }: { children: ReactNode }) {
  return children ? (
    <div className="alert" role="alert">
      <Icon name="alert" />
      <span>{children}</span>
    </div>
  ) : null;
}

export function Notice(props: { tone?: 'ask' | 'warn' | 'bad' | 'good'; title?: string; children?: ReactNode; role?: 'status' | 'alert' }) {
  return (
    <div className={props.tone ? `notice ${props.tone}` : 'notice'} role={props.role ?? 'status'}>
      {props.title && <strong>{props.title}</strong>}
      {props.children}
    </div>
  );
}

/** What a screen or pane says when it has nothing to show, and what to do about it. */
export function Empty(props: { icon: IconName; title: string; children?: ReactNode; role?: 'alert' }) {
  return (
    <div className="empty" role={props.role}>
      <Icon name={props.icon} size={28} />
      <h2>{props.title}</h2>
      {props.children && <p className="muted">{props.children}</p>}
    </div>
  );
}

/** The shape of a list or a message while it is on its way. */
export function Skeleton({ rows = 5, label }: { rows?: number; label: string }) {
  return (
    <div className="skeleton" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  );
}

export function Field(props: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{props.label}</span>
      {props.children}
      {props.hint && <small className="muted">{props.hint}</small>}
    </label>
  );
}

/** A choice between a few things, all visible. */
export function Segmented<T extends string>(props: { label: string; value: T; options: readonly (readonly [T, ReactNode])[]; onChange: (value: T) => void }) {
  return (
    <div className="segmented" role="group" aria-label={props.label}>
      {props.options.map(([value, label]) => (
        <button type="button" key={value} aria-pressed={props.value === value} onClick={() => props.onChange(value)}>
          {label}
        </button>
      ))}
    </div>
  );
}

const LANGUAGES: readonly (readonly [Lang, short: string, name: string])[] = [
  ['it', 'IT', 'Italiano'],
  ['en', 'EN', 'English'],
];

/** Italian or English: in the sidebar, on the screens without one, and on phones at the top of the settings pages. */
export function LanguageSwitch() {
  const current = useLang();
  return (
    <div className="segmented language" role="group" aria-label={tr('Lingua', 'Language')}>
      {LANGUAGES.map(([value, short, name]) => (
        <button type="button" key={value} lang={value} title={name} aria-label={name} aria-pressed={current === value} onClick={() => setLang(value)}>
          {short}
        </button>
      ))}
    </div>
  );
}

export function CopyButton({ value, label = tr('Copia', 'Copy'), className }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [value]);
  return (
    <button type="button" className={className} title={label} onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}>
      <Icon name={copied ? 'check' : 'copy'} />
      <span>{copied ? tr('Copiato', 'Copied') : label}</span>
    </button>
  );
}

/** A code shown once, with a copy button. */
export function Secret({ title, value }: { title: string; value: string }) {
  return (
    <div className="secret" role="status">
      <strong>{title}</strong>
      <code>{value}</code>
      <div>
        <CopyButton value={value} />
      </div>
    </div>
  );
}

/** A button that asks once more before doing something that matters or can't be undone. */
export function Confirm(props: { label: string; confirm: string; onConfirm: () => void; disabled?: boolean; icon?: IconName; tone?: 'danger' | 'plain' }) {
  const [asking, setAsking] = useState(false);
  return asking ? (
    <span className="confirm">
      <button type="button" className={props.tone === 'plain' ? 'primary' : 'danger solid'} disabled={props.disabled} onClick={() => (setAsking(false), props.onConfirm())}>
        {props.confirm}
      </button>
      <button type="button" onClick={() => setAsking(false)}>
        {tr('Annulla', 'Cancel')}
      </button>
    </span>
  ) : (
    <button type="button" className={props.tone === 'plain' ? 'quiet' : 'danger quiet'} disabled={props.disabled} onClick={() => setAsking(true)}>
      {props.icon && <Icon name={props.icon} />}
      {props.label}
    </button>
  );
}

export function when(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  const now = new Date();
  if (now.toDateString() === date.toDateString()) return date.toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' });
  return date.toLocaleDateString(locale(), { day: 'numeric', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

export const noSubject = () => tr('(nessun oggetto)', '(no subject)');

/** Day and time in full, for the message being read. */
export const fullDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' }) : '');

export const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`);

/** "Marco Bianchi <marco@x.example>" → "Marco Bianchi". */
export const displayName = (from: string) => from.replace(/\s*<[^>]*>$/, '').replace(/^"|"$/g, '') || from;
/** "Marco Bianchi <marco@x.example>" → "marco@x.example". */
export const emailOf = (from: string) => /<([^>]*)>\s*$/.exec(from)?.[1] ?? from.trim();

/** A sender's initials, on a tint that stays the same for the same address. */
export function Avatar({ who }: { who: string }) {
  const words = displayName(who).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const initials = ((words[0]?.[0] ?? '?') + (words.length > 1 ? words[1]![0] : '')).toUpperCase();
  const tint = [...emailOf(who).toLowerCase()].reduce((n, c) => n + c.charCodeAt(0), 0) % 5;
  return (
    <span className={`avatar tint${tint}`} aria-hidden="true">
      {initials}
    </span>
  );
}

interface Toast {
  text: string;
  /** Offered beside the text, e.g. to take back what was just done. */
  action?: { label: string; run: () => void } | undefined;
}

/** A short confirmation that something happened. */
export function notify(text: string, action?: Toast['action']): void {
  window.dispatchEvent(new CustomEvent<Toast>('mcpost-notify', { detail: { text, action } }));
}

export function Toaster() {
  const [toast, setToast] = useState<Toast>();
  useEffect(() => {
    let timer: number | undefined;
    const show = (event: Event) => {
      const next = (event as CustomEvent<Toast>).detail;
      setToast(next);
      window.clearTimeout(timer);
      // Longer when there is something to press.
      timer = window.setTimeout(() => setToast(undefined), next.action ? 8000 : 3000);
    };
    window.addEventListener('mcpost-notify', show);
    return () => {
      window.removeEventListener('mcpost-notify', show);
      window.clearTimeout(timer);
    };
  }, []);
  return (
    <div className="toast" role="status" aria-live="polite">
      {toast && (
        <>
          <span>{toast.text}</span>
          {toast.action && (
            <button type="button" onClick={() => (toast.action!.run(), setToast(undefined))}>
              {toast.action.label}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** Set while a screen holds edits that leaving it would lose. */
let unsaved = false;
export const setUnsaved = (value: boolean) => {
  unsaved = value;
};
/** True when it is fine to leave: nothing unsaved, or the person says to drop it. */
export function mayLeave(): boolean {
  if (unsaved && !window.confirm(tr('Vuoi scartare le modifiche non salvate?', 'Discard your unsaved changes?'))) return false;
  unsaved = false;
  return true;
}
window.addEventListener('beforeunload', (event) => {
  if (unsaved) event.preventDefault();
});
