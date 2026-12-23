import { useState, type FormEvent } from 'react';
import { mail } from '../api.js';
import type { Mailbox } from '../types.js';
import { Alert, Confirm, Field, Page, notify, useAction, useLoad } from '../ui.js';

const PROVIDERS = {
  gmail: { name: 'Gmail', password: 'App password', hint: 'Gmail needs 2-step verification to create one. Stored encrypted.' },
  aruba: { name: 'Aruba', password: 'Mailbox password', hint: 'Stored encrypted.' },
  icloud: {
    name: 'iCloud',
    password: 'App-specific password',
    hint: 'Create one at account.apple.com (needs two-factor authentication). Use your @icloud.com, @me.com or @mac.com address. Stored encrypted.',
  },
} as const;

export function Mailboxes() {
  const list = useLoad(async () => (await mail<{ items: Mailbox[] }>('GET', '/mailboxes')).items, 'mailboxes');
  const [provider, setProvider] = useState<Mailbox['provider']>('gmail');
  const [address, setAddress] = useState('');
  const [appPassword, setAppPassword] = useState('');
  const [label, setLabel] = useState('');
  const add = useAction();
  const remove = useAction();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void add.run(async () => {
      await mail('POST', '/mailboxes', { provider, address, appPassword, label: label.trim() || null });
      setAddress('');
      setAppPassword('');
      setLabel('');
      notify('Mailbox added');
      list.reload();
    });
  };

  return (
    <Page title="Mailboxes" subtitle="The accounts MCPost reads from and writes to">
      <div className="columns">
        <section className="card grow">
          <h2>Connected</h2>
          <Alert>{list.error ?? remove.error}</Alert>
          {list.data?.length === 0 && <p className="muted">None yet.</p>}
          {list.data?.map((m) => (
            <div className="item" key={m.id}>
              <div>
                <strong>{m.address}</strong>
                <span className="muted small">
                  {PROVIDERS[m.provider].name}
                  {m.label ? ` · ${m.label}` : ''}
                </span>
              </div>
              <div className="row">
                <span className={m.watching ? 'pill good' : 'pill'}>{m.watching ? 'Watching' : 'Not watching'}</span>
                <Confirm
                  label="Remove"
                  confirm="Remove, with its drafts and tracked threads"
                  disabled={remove.busy}
                  onConfirm={() =>
                    void remove.run(async () => {
                      await mail('DELETE', `/mailboxes/${m.id}`);
                      notify('Mailbox removed');
                      list.reload();
                    })
                  }
                />
              </div>
            </div>
          ))}
        </section>
        <form className="card side" onSubmit={submit}>
          <h2>Add a mailbox</h2>
          <Field label="Provider">
            <select value={provider} onChange={(e) => setProvider(e.target.value as Mailbox['provider'])}>
              {Object.entries(PROVIDERS).map(([id, p]) => (
                <option key={id} value={id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Email address">
            <input type="email" value={address} onChange={(e) => setAddress(e.target.value)} required />
          </Field>
          <Field
            label={PROVIDERS[provider].password}
            hint={PROVIDERS[provider].hint}
          >
            <input type="password" value={appPassword} onChange={(e) => setAppPassword(e.target.value)} autoComplete="off" required />
          </Field>
          <Field label="Label (optional)">
            <input value={label} maxLength={64} onChange={(e) => setLabel(e.target.value)} />
          </Field>
          <Alert>{add.error}</Alert>
          <button type="submit" className="primary" disabled={add.busy}>
            {add.busy ? 'Testing login…' : 'Test login and add'}
          </button>
        </form>
      </div>
    </Page>
  );
}
