import { useEffect, useRef, useState, type FormEvent } from 'react';
import { session, tabTokenId } from '../api.js';
import { Icon } from '../icons.js';
import { tr } from '../lang.js';
import type { ApiToken } from '../types.js';
import { Alert, Confirm, CopyButton, Field, Notice, Page, Secret, Skeleton, useAction, useLoad, when } from '../ui.js';
import { ASSISTANT_RIGHTS, RightsFields, rightsBody } from './Rights.js';
import { Recipients, SendLog, SendTag } from './Sending.js';

const active = (t: ApiToken) => !t.revokedAt && (!t.expiresAt || new Date(t.expiresAt) > new Date());

export function Access({ username, onSignOut }: { username: string; onSignOut: () => void }) {
  const list = useLoad(async () => (await session<{ items: ApiToken[] }>('GET', '/me/api-tokens')).items.filter(active), 'tokens');
  const [name, setName] = useState('');
  const [rights, setRights] = useState(ASSISTANT_RIGHTS);
  const [secret, setSecret] = useState<{ name: string; renewed: boolean; value: string }>();
  const create = useAction();
  const row = useAction();
  const shown = useRef<HTMLDivElement>(null);
  // A new value is shown once, at the top of the tokens: bring it into view.
  useEffect(() => {
    if (secret) shown.current?.scrollIntoView({ block: 'nearest' });
  }, [secret?.value]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void create.run(async () => {
      const res = await session<{ token: string }>('POST', '/me/api-tokens', {
        name,
        ...rightsBody(rights),
      });
      setSecret({ name, renewed: false, value: res.token });
      setName('');
      // Never carried over to the next token by accident.
      setRights({ ...rights, sendTo: 'none' });
      list.reload();
    });
  };

  const endpoint = `${window.location.origin}/mcp`;
  const command = `claude mcp add --transport http mcpost ${endpoint} --header "Authorization: Bearer mcp_…"`;

  return (
    <Page title={tr('Accesso API', 'API access')} subtitle={tr('App collegate e token per i tuoi script e assistenti AI. Scegli tu cosa può fare ciascuno, e se può inviare.', 'Connected apps, and tokens for your scripts and AI assistants. You choose what each may do, and whether it can send.')}>
      <div className="columns">
        <div className="stack grow">
          <div ref={shown}>
            {secret && (
              <Secret
                key={secret.value}
                value={secret.value}
                title={
                  secret.renewed
                    ? tr(`Nuovo valore per ${secret.name}. Copialo ora: viene mostrato una volta sola.`, `New value for ${secret.name}. Copy it now: it is shown only once.`)
                    : tr(`Token per ${secret.name}. Copialo ora: viene mostrato una volta sola.`, `Token for ${secret.name}. Copy it now: it is shown only once.`)
                }
              />
            )}
          </div>
          <section className="section">
            <h2>{tr('I tuoi token e le app collegate', 'Your tokens and connected apps')}</h2>
            <Alert>{list.error ?? row.error}</Alert>
            {!list.data && !list.error && <Skeleton rows={3} label={tr('Caricamento dei token', 'Loading tokens')} />}
            <ul className="records">
              {list.data?.map((t) => {
                const mine = t.id === tabTokenId();
                return (
                  <li key={t.id}>
                    <div className="record-main">
                      <strong>
                        {t.name}
                        {mine && <span className="tag">{tr('Questa scheda', 'This tab')}</span>}
                        <SendTag sendTo={t.sendTo} />
                      </strong>
                      <span className="meta muted small">
                        {t.appHost ? <span>{tr('App collegata:', 'Connected app:')} {t.appHost}</span> : <code>{t.prefix}…</code>}
                        <span>{t.lastUsedAt ? `${tr('Ultimo uso:', 'Used')} ${when(t.lastUsedAt)}` : tr('Mai usato', 'Never used')}</span>
                        {t.expiresAt && <span>{tr('Scadenza:', 'Expires')} {when(t.expiresAt)}</span>}
                      </span>
                      <span className="scopes">
                        {t.scopes.map((s) => (
                          <span className="scope" key={s}>
                            {s}
                          </span>
                        ))}
                      </span>
                    </div>
                    {/* This tab's own token is managed by the app: rotating it here would only break the tab. */}
                    {!mine && (
                      <div className="row">
                        {/* A connected app renews its own token. */}
                        {!t.appHost && (
                          <Confirm
                            label={tr('Rigenera', 'Rotate')}
                            confirm={tr('Sostituisci il valore', 'Replace the value')}
                            disabled={row.busy}
                            onConfirm={() =>
                              void row.run(async () => {
                                const res = await session<{ token: string }>('POST', `/me/api-tokens/${t.id}/rotate`);
                                setSecret({ name: t.name, renewed: true, value: res.token });
                                list.reload();
                              })
                            }
                          />
                        )}
                        <Confirm
                          label={tr('Revoca', 'Revoke')}
                          confirm={t.appHost ? tr('Scollega l’app', 'Disconnect app') : tr('Revoca il token', 'Revoke token')}
                          disabled={row.busy}
                          onConfirm={() =>
                            void row.run(async () => {
                              await session('DELETE', `/me/api-tokens/${t.id}`);
                              list.reload();
                            })
                          }
                        />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
          <Recipients />
          <SendLog />
          <section className="section">
            <h2>{tr('Collega un assistente', 'Connect an assistant')}</h2>
            <p className="muted">
              {tr('Per ChatGPT e le altre app che accedono con OAuth, aggiungi questo indirizzo come server MCP personalizzato. L’app ti porterà poi qui a scegliere cosa può fare.', 'For ChatGPT and other apps that sign in with OAuth, add this address as a custom MCP server. The app then sends you here to choose what it may do.')}
            </p>
            <code>{endpoint}</code>
            <p className="muted">{tr('Per i client che usano un token, creane prima uno. In Claude Code, esegui questo comando con il tuo token al posto di mcp_…', 'For clients that take a token, create one first. In Claude Code, run this with your token in place of mcp_…')}</p>
            <code>{command}</code>
            <div className="row">
              <CopyButton value={endpoint} label={tr('Copia indirizzo', 'Copy address')} />
              <CopyButton value={command} label={tr('Copia comando', 'Copy command')} />
            </div>
          </section>
          <Password />
          <section className="section">
            <h2>{tr('Accesso effettuato come', 'Signed in as')} {username}</h2>
            <div>
              <button type="button" onClick={onSignOut}>
                <Icon name="signout" />
                {tr('Esci', 'Sign out')}
              </button>
            </div>
          </section>
        </div>
        <form className="panel side" onSubmit={submit}>
          <h2>{tr('Nuovo token', 'New token')}</h2>
          <Field label={tr('Nome', 'Name')}>
            <input value={name} maxLength={64} placeholder={tr('Claude sul mio portatile', 'Claude on my laptop')} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <RightsFields rights={rights} onChange={setRights} />
          <Alert>{create.error}</Alert>
          <button type="submit" className="primary" disabled={create.busy || rights.scopes.length === 0}>
            {tr('Crea token', 'Create token')}
          </button>
        </form>
      </div>
    </Page>
  );
}

function Password() {
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNew] = useState('');
  const [done, setDone] = useState(false);
  const action = useAction();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setDone(false);
    void action.run(async () => {
      await session('POST', '/me/password', { currentPassword, newPassword });
      setCurrent('');
      setNew('');
      setDone(true);
    });
  };

  return (
    <section className="section">
      <h2>Password</h2>
      {!open ? (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            {tr('Cambia password', 'Change password')}
          </button>
        </div>
      ) : (
        <form className="stack narrow-form" onSubmit={submit}>
          <Field label={tr('Password attuale', 'Current password')}>
            <input type="password" value={currentPassword} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
          </Field>
          <Field label={tr('Nuova password', 'New password')} hint={tr('Almeno 12 caratteri. Chiude le tue altre sessioni; i token API continuano a funzionare.', 'At least 12 characters. Signs out your other sessions; API tokens keep working.')}>
            <input type="password" value={newPassword} onChange={(e) => setNew(e.target.value)} autoComplete="new-password" minLength={12} required />
          </Field>
          <Alert>{action.error}</Alert>
          {done && <Notice tone="good" title={tr('Password cambiata.', 'Password changed.')} />}
          <div className="row">
            <button type="submit" className="primary" disabled={action.busy}>
              {tr('Cambia password', 'Change password')}
            </button>
            <button type="button" className="quiet" onClick={() => setOpen(false)}>
              {tr('Chiudi', 'Close')}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
