import { useMemo, useState, type FormEvent } from 'react';
import { ApiError, session } from '../api.js';
import { Mark } from '../icons.js';
import { tr } from '../lang.js';
import { Alert, LanguageSwitch, Notice, Skeleton, message, useAction, useLoad } from '../ui.js';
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
  const asking = useLoad<{ ok?: Asking; refused?: ApiError }>(async () => {
    try {
      return { ok: await session<Asking>('POST', '/me/oauth/request', request) };
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 400) throw err;
      return { refused: err };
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
  const refused = asking.data?.refused;
  const problem =
    asking.error ?? (refused && (refused.code === 'validation_failed' ? tr('Questo link è incompleto. Ricomincia dall’app.', 'This link is incomplete. Start again from the app.') : message(refused)));
  return (
    <main className="centered">
      <div className="consent">
        <LanguageSwitch />
        <div className="hero">
          <Mark size={40} />
          <h1>{app ? tr(`Collegare ${app.client.name}?`, `Connect ${app.client.name}?`) : tr('Collega un’app', 'Connect an app')}</h1>
          <div className="row">
            <span className="muted">{tr('Accesso effettuato come', 'Signed in as')} {username}</span>
            <button type="button" className="quiet" onClick={onSwitch}>
              {tr('Usa un altro account', 'Use another account')}
            </button>
          </div>
        </div>
        {!asking.data && !asking.error && <Skeleton rows={3} label={tr('Verifica dell’app', 'Checking the app')} />}
        <Alert>{problem}</Alert>
        {problem && (
          <a className="button" href="#/inbox">
            {tr('Vai a MCPost', 'Go to MCPost')}
          </a>
        )}
        {app && (
          <form className="panel" onSubmit={submit}>
            <p>
              <strong>{app.client.host}</strong>{' '}
              {tr('chiede l’accesso alla tua posta in MCPost. Poi tornerai a', 'asks for access to your mail in MCPost. Afterwards you go back to')}{' '}
              <strong>{app.loopback ? tr('un programma su questo computer', 'a program on this computer') : app.redirectHost}</strong>.
            </p>
            {app.loopback ? (
              <Notice tone="warn" title={tr('Hai appena avviato tu questa richiesta?', 'Did you just start this yourself?')}>
                <span>{tr('L’app è in esecuzione su questo computer, quindi il suo nome non può essere verificato. Consenti solo se hai iniziato tu a collegarla un momento fa.', 'The app runs on this computer, so its name can’t be checked. Allow it only if you started connecting it a moment ago.')}</span>
              </Notice>
            ) : (
              <p className="muted small">{tr('Consenti solo se hai avviato tu la richiesta e conosci quell’indirizzo.', 'Allow it only if you started this and know that address.')}</p>
            )}
            <RightsFields rights={rights} onChange={setRights} />
            <p className="muted small">{tr('Puoi scollegarla in qualsiasi momento da Accesso API.', 'You can disconnect it at any time under API access.')}</p>
            <Alert>{allow.error}</Alert>
            <div className="row">
              <button type="submit" className="primary" disabled={allow.busy || leaving || rights.scopes.length === 0}>
                {tr('Consenti', 'Allow')}
              </button>
              <button type="button" disabled={allow.busy || leaving} onClick={() => leave(app.denyTo)}>
                {tr('Rifiuta', 'Deny')}
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}
