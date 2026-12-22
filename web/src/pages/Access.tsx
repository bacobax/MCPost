import { useState, type FormEvent } from 'react';
import { session, tabTokenId } from '../api.js';
import type { ApiToken } from '../types.js';
import { Alert, Confirm, Field, Page, Secret, useAction, useLoad, when } from '../ui.js';

const SCOPES = [
  ['mail:read', 'Read mail', 'mail:read'],
  ['drafts:write', 'Write drafts', 'drafts:write'],
  ['threads:read', 'Read tracked threads', 'threads:read'],
  ['threads:write', 'Track threads', 'threads:write'],
  ['mailboxes:write', 'Manage mailboxes', 'mailboxes:write'],
  ['mail:send', 'Send mail', 'REST only, never through MCP'],
] as const;

const active = (t: ApiToken) => !t.revokedAt && (!t.expiresAt || new Date(t.expiresAt) > new Date());

export function Access() {
  const list = useLoad(async () => (await session<{ items: ApiToken[] }>('GET', '/me/api-tokens')).items.filter(active), 'tokens');
  const [name, setName] = useState('');
  // The LLM preset: no sending, no mailbox registration.
  const [scopes, setScopes] = useState<string[]>(['mail:read', 'drafts:write', 'threads:read', 'threads:write']);
  const [expiry, setExpiry] = useState('');
  const [secret, setSecret] = useState<{ title: string; value: string }>();
  const [changing, setChanging] = useState(false);
  const create = useAction();
  const row = useAction();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void create.run(async () => {
      const res = await session<{ token: string }>('POST', '/me/api-tokens', {
        name,
        scopes,
        // The end of the chosen day, in the browser's time zone.
        ...(expiry ? { expiresAt: new Date(`${expiry}T23:59:59`).toISOString() } : {}),
      });
      setSecret({ title: 'Your new token. Shown only once.', value: res.token });
      setName('');
      list.reload();
    });
  };

  return (
    <Page
      title="API access"
      subtitle="Tokens for your scripts and AI assistants"
      actions={
        <button type="button" aria-pressed={changing} onClick={() => setChanging(!changing)}>
          Change password
        </button>
      }
    >
      <div className="columns">
        <div className="stack grow">
          {changing && <Password />}
          <section className="card">
            <h2>Your tokens</h2>
            <Alert>{list.error ?? row.error}</Alert>
            {list.data?.map((t) => {
              const mine = t.id === tabTokenId();
              return (
                <div className="item" key={t.id}>
                  <div>
                    <strong>{mine ? `${t.name} (this tab)` : t.name}</strong>
                    <span className="muted small">
                      {t.prefix}… · {t.lastUsedAt ? `used ${when(t.lastUsedAt)}` : 'never used'}
                      {t.expiresAt ? ` · expires ${when(t.expiresAt)}` : ''}
                    </span>
                    <span className="row">
                      {t.scopes.map((s) => (
                        <span className={s === 'mail:send' ? 'pill warn' : 'pill'} key={s}>
                          {s}
                        </span>
                      ))}
                      {!t.scopes.includes('mail:send') && <span className="pill good">Can’t send</span>}
                    </span>
                  </div>
                  {/* This tab's own token is managed by the app: rotating it here would only break the tab. */}
                  {!mine && (
                    <div className="row">
                      <Confirm
                        label="Rotate"
                        confirm="Replace the value"
                        disabled={row.busy}
                        onConfirm={() =>
                          void row.run(async () => {
                            const res = await session<{ token: string }>('POST', `/me/api-tokens/${t.id}/rotate`);
                            setSecret({ title: `New value for ${t.name}. Shown only once.`, value: res.token });
                            list.reload();
                          })
                        }
                      />
                      <Confirm
                        label="Revoke"
                        confirm="Revoke token"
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
                </div>
              );
            })}
          </section>
          <section className="card">
            <h2>Connect an assistant (MCP)</h2>
            <span>Point your MCP client at this address and give it a token from the list.</span>
            <code>
              {window.location.origin}/mcp
              <br />
              Authorization: Bearer mcp_…
            </code>
          </section>
        </div>
        <form className="card side" onSubmit={submit}>
          <h2>New token</h2>
          <Field label="Name">
            <input value={name} maxLength={64} onChange={(e) => setName(e.target.value)} required />
          </Field>
          {SCOPES.map(([scope, title, hint]) => (
            <label className="check" key={scope}>
              <input
                type="checkbox"
                checked={scopes.includes(scope)}
                onChange={(e) => setScopes(e.target.checked ? [...scopes, scope] : scopes.filter((s) => s !== scope))}
              />
              <span>
                <strong>{title}</strong>
                <br />
                <small className="muted">{hint}</small>
              </span>
            </label>
          ))}
          <Field label="Expires (optional)">
            <input type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} />
          </Field>
          <Alert>{create.error}</Alert>
          <button type="submit" className="primary" disabled={create.busy || scopes.length === 0}>
            Create token
          </button>
          {secret && <Secret key={secret.value} {...secret} />}
        </form>
      </div>
    </Page>
  );
}

function Password() {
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
    <form className="card" onSubmit={submit}>
      <h2>Change password</h2>
      <Field label="Current password">
        <input type="password" value={currentPassword} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
      </Field>
      <Field label="New password" hint="At least 12 characters. Signs out your other sessions; API tokens keep working.">
        <input type="password" value={newPassword} onChange={(e) => setNew(e.target.value)} autoComplete="new-password" minLength={12} required />
      </Field>
      <Alert>{action.error}</Alert>
      {done && (
        <div className="notice" role="status">
          Password changed.
        </div>
      )}
      <button type="submit" className="primary" disabled={action.busy}>
        Change password
      </button>
    </form>
  );
}
