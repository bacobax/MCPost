import { useEffect, useRef, useState, type FormEvent } from 'react';
import { session, tabTokenId } from '../api.js';
import { Icon } from '../icons.js';
import type { ApiToken } from '../types.js';
import { Alert, Confirm, CopyButton, Field, Notice, Page, Secret, Skeleton, useAction, useLoad, when } from '../ui.js';
import { ASSISTANT_RIGHTS, RightsFields, rightsBody } from './Rights.js';
import { Recipients, SendLog, SendTag } from './Sending.js';

const active = (t: ApiToken) => !t.revokedAt && (!t.expiresAt || new Date(t.expiresAt) > new Date());

export function Access({ username, onSignOut }: { username: string; onSignOut: () => void }) {
  const list = useLoad(async () => (await session<{ items: ApiToken[] }>('GET', '/me/api-tokens')).items.filter(active), 'tokens');
  const [name, setName] = useState('');
  const [rights, setRights] = useState(ASSISTANT_RIGHTS);
  const [secret, setSecret] = useState<{ title: string; value: string }>();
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
      setSecret({ title: `Token for ${name}. Copy it now: it is shown only once.`, value: res.token });
      setName('');
      // Never carried over to the next token by accident.
      setRights({ ...rights, sendTo: 'none' });
      list.reload();
    });
  };

  const endpoint = `${window.location.origin}/mcp`;
  const command = `claude mcp add --transport http mcpost ${endpoint} --header "Authorization: Bearer mcp_…"`;

  return (
    <Page title="API access" subtitle="Connected apps, and tokens for your scripts and AI assistants. You choose what each may do, and whether it can send.">
      <div className="columns">
        <div className="stack grow">
          <div ref={shown}>{secret && <Secret key={secret.value} {...secret} />}</div>
          <section className="section">
            <h2>Your tokens and connected apps</h2>
            <Alert>{list.error ?? row.error}</Alert>
            {!list.data && !list.error && <Skeleton rows={3} label="Loading tokens" />}
            <ul className="records">
              {list.data?.map((t) => {
                const mine = t.id === tabTokenId();
                return (
                  <li key={t.id}>
                    <div className="record-main">
                      <strong>
                        {t.name}
                        {mine && <span className="tag">This tab</span>}
                        <SendTag sendTo={t.sendTo} />
                      </strong>
                      <span className="meta muted small">
                        {t.appHost ? <span>Connected app: {t.appHost}</span> : <code>{t.prefix}…</code>}
                        <span>{t.lastUsedAt ? `Used ${when(t.lastUsedAt)}` : 'Never used'}</span>
                        {t.expiresAt && <span>Expires {when(t.expiresAt)}</span>}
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
                            label="Rotate"
                            confirm="Replace the value"
                            disabled={row.busy}
                            onConfirm={() =>
                              void row.run(async () => {
                                const res = await session<{ token: string }>('POST', `/me/api-tokens/${t.id}/rotate`);
                                setSecret({ title: `New value for ${t.name}. Copy it now: it is shown only once.`, value: res.token });
                                list.reload();
                              })
                            }
                          />
                        )}
                        <Confirm
                          label="Revoke"
                          confirm={t.appHost ? 'Disconnect app' : 'Revoke token'}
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
            <h2>Connect an assistant</h2>
            <p className="muted">
              For ChatGPT and other apps that sign in with OAuth, add this address as a custom MCP server. The app then sends you here to choose what it may do.
            </p>
            <code>{endpoint}</code>
            <p className="muted">For clients that take a token, create one first. In Claude Code, run this with your token in place of mcp_…</p>
            <code>{command}</code>
            <div className="row">
              <CopyButton value={endpoint} label="Copy address" />
              <CopyButton value={command} label="Copy command" />
            </div>
          </section>
          <Password />
          <section className="section">
            <h2>Signed in as {username}</h2>
            <div>
              <button type="button" onClick={onSignOut}>
                <Icon name="signout" />
                Sign out
              </button>
            </div>
          </section>
        </div>
        <form className="panel side" onSubmit={submit}>
          <h2>New token</h2>
          <Field label="Name">
            <input value={name} maxLength={64} placeholder="Claude on my laptop" onChange={(e) => setName(e.target.value)} required />
          </Field>
          <RightsFields rights={rights} onChange={setRights} />
          <Alert>{create.error}</Alert>
          <button type="submit" className="primary" disabled={create.busy || rights.scopes.length === 0}>
            Create token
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
            Change password
          </button>
        </div>
      ) : (
        <form className="stack narrow-form" onSubmit={submit}>
          <Field label="Current password">
            <input type="password" value={currentPassword} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
          </Field>
          <Field label="New password" hint="At least 12 characters. Signs out your other sessions; API tokens keep working.">
            <input type="password" value={newPassword} onChange={(e) => setNew(e.target.value)} autoComplete="new-password" minLength={12} required />
          </Field>
          <Alert>{action.error}</Alert>
          {done && <Notice tone="good" title="Password changed." />}
          <div className="row">
            <button type="submit" className="primary" disabled={action.busy}>
              Change password
            </button>
            <button type="button" className="quiet" onClick={() => setOpen(false)}>
              Close
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
