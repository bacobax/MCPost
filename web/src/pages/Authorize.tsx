import { useMemo, useState, type FormEvent } from 'react';
import { ApiError, session } from '../api.js';
import { Mark } from '../icons.js';
import { Alert, Notice, Skeleton, useAction, useLoad } from '../ui.js';
import { ASSISTANT_RIGHTS, RightsFields, rightsBody } from './Rights.js';

/** POST /me/oauth/request */
interface Asking {
  client: { name: string; host: string };
  redirectHost: string;
  loopback: boolean;
  denyTo: string;
}

/** Where /oauth/authorize leads (SPEC §1.8): an app asks for access, and the signed-in user decides what it gets. */
export function Authorize({ query, username, onSwitch }: { query: string; username: string; onSwitch: () => void }) {
  const request = useMemo(() => Object.fromEntries(new URLSearchParams(query)), [query]);
  const asking = useLoad<{ ok?: Asking; refused?: string }>(async () => {
    try {
      return { ok: await session<Asking>('POST', '/me/oauth/request', request) };
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 400) throw err;
      return { refused: err.code === 'validation_failed' ? 'This link is incomplete. Start again from the app.' : err.message };
    }
  }, query);
  const [rights, setRights] = useState(ASSISTANT_RIGHTS);
  const [leaving, setLeaving] = useState(false);
  const allow = useAction();

  const leave = (url: string) => {
    setLeaving(true);
    window.location.replace(url);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void allow.run(async () => {
      const res = await session<{ redirectTo: string }>('POST', '/me/oauth/approve', { request, ...rightsBody(rights) });
      leave(res.redirectTo);
    });
  };

  const app = asking.data?.ok;
  const problem = asking.error ?? asking.data?.refused;
  return (
    <main className="centered">
      <div className="consent">
        <div className="hero">
          <Mark size={40} />
          <h1>{app ? `Connect ${app.client.name}?` : 'Connect an app'}</h1>
          <div className="row">
            <span className="muted">Signed in as {username}</span>
            <button type="button" className="quiet" onClick={onSwitch}>
              Use another account
            </button>
          </div>
        </div>
        {!asking.data && !asking.error && <Skeleton rows={3} label="Checking the app" />}
        <Alert>{problem}</Alert>
        {problem && (
          <a className="button" href="#/inbox">
            Go to MCPost
          </a>
        )}
        {app && (
          <form className="panel" onSubmit={submit}>
            <p>
              <strong>{app.client.host}</strong> asks for access to your mail in MCPost. Afterwards you go back to{' '}
              <strong>{app.loopback ? 'a program on this computer' : app.redirectHost}</strong>.
            </p>
            {app.loopback ? (
              <Notice tone="warn" title="Did you just start this yourself?">
                <span>The app runs on this computer, so its name can’t be checked. Allow it only if you started connecting it a moment ago.</span>
              </Notice>
            ) : (
              <p className="muted small">Allow it only if you started this and know that address.</p>
            )}
            <RightsFields rights={rights} onChange={setRights} />
            <p className="muted small">You can disconnect it at any time under API access.</p>
            <Alert>{allow.error}</Alert>
            <div className="row">
              <button type="submit" className="primary" disabled={allow.busy || leaving || rights.scopes.length === 0}>
                Allow
              </button>
              <button type="button" disabled={allow.busy || leaving} onClick={() => leave(app.denyTo)}>
                Deny
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}
