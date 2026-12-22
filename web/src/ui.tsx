/** Small shared pieces. Email content only ever goes through JSX text, never HTML (SPEC §8.1). */
import { useCallback, useEffect, useState, type ReactNode } from 'react';

export const message = (err: unknown) => (err instanceof Error ? err.message : 'Something went wrong');

/** Loads on mount and whenever `key` changes. `reload` fetches again, keeping what is shown. */
export function useLoad<T>(load: () => Promise<T>, key: string) {
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>({ key });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    load().then(
      (data) => current && setState({ key, data }),
      (err: unknown) => current && setState({ key, error: message(err) }),
    );
    return () => {
      current = false;
    };
  }, [key, version]);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const fresh = state.key === key;
  return { data: fresh ? state.data : undefined, error: fresh ? state.error : undefined, reload };
}

/** Runs one action at a time and keeps its error. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, clear: () => setError(undefined) };
}

export function Page(props: { title: string; subtitle: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <header className="bar">
        <div>
          <h1>{props.title}</h1>
          <span className="muted">{props.subtitle}</span>
        </div>
        <div className="row">{props.actions}</div>
      </header>
      {props.children}
    </>
  );
}

export function Alert({ children }: { children: ReactNode }) {
  return children ? (
    <div className="alert" role="alert">
      {children}
    </div>
  ) : null;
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

/** A code shown once, with a copy button. */
export function Secret({ title, value }: { title: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="notice" role="status">
      <strong>{title}</strong>
      <code>{value}</code>
      <div>
        <button type="button" onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

/** A button that asks once more before doing something that can't be undone. */
export function Confirm(props: { label: string; confirm: string; onConfirm: () => void; disabled?: boolean }) {
  const [asking, setAsking] = useState(false);
  return asking ? (
    <span className="row">
      <button type="button" className="danger" disabled={props.disabled} onClick={() => (setAsking(false), props.onConfirm())}>
        {props.confirm}
      </button>
      <button type="button" onClick={() => setAsking(false)}>
        Cancel
      </button>
    </span>
  ) : (
    <button type="button" className="danger" disabled={props.disabled} onClick={() => setAsking(true)}>
      {props.label}
    </button>
  );
}

export function when(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  const today = new Date().toDateString() === date.toDateString();
  return date.toLocaleString(undefined, today ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' });
}

/** "Marco Bianchi <marco@x.example>" → "Marco Bianchi". */
export const displayName = (from: string) => from.replace(/\s*<[^>]*>$/, '').replace(/^"|"$/g, '') || from;
/** "Marco Bianchi <marco@x.example>" → "marco@x.example". */
export const emailOf = (from: string) => /<([^>]*)>\s*$/.exec(from)?.[1] ?? from.trim();

/** A short confirmation that something happened. */
export function notify(text: string): void {
  window.dispatchEvent(new CustomEvent('mcpost-notify', { detail: text }));
}

export function Toaster() {
  const [text, setText] = useState('');
  useEffect(() => {
    let timer: number | undefined;
    const show = (event: Event) => {
      setText((event as CustomEvent<string>).detail);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setText(''), 3000);
    };
    window.addEventListener('mcpost-notify', show);
    return () => {
      window.removeEventListener('mcpost-notify', show);
      window.clearTimeout(timer);
    };
  }, []);
  return (
    <div className="toast" role="status" aria-live="polite">
      {text}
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
  if (unsaved && !window.confirm('Discard your unsaved changes?')) return false;
  unsaved = false;
  return true;
}
window.addEventListener('beforeunload', (event) => {
  if (unsaved) event.preventDefault();
});
