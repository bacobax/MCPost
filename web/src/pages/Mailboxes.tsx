import { useState, type FormEvent } from 'react';
import { mail } from '../api.js';
import type { Mailbox } from '../types.js';
import { Alert, Confirm, Field, Page, Segmented, Skeleton, notify, useAction, useLoad } from '../ui.js';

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
    <Page title="Mailboxes" subtitle="The accounts MCPost reads from and writes to.">
      <div className="columns">
        <section className="section grow">
          <h2>Connected</h2>
          <Alert>{list.error ?? remove.error}</Alert>
          {!list.data && !list.error && <Skeleton rows={3} label="Loading mailboxes" />}
          {list.data?.length === 0 && <p className="muted">None yet. Add your first one with the form.</p>}
          <ul className="records">
            {list.data?.map((m) => (
              <li key={m.id}>
                <span className={`provider ${m.provider}`} aria-hidden="true">
                  {PROVIDERS[m.provider].name.charAt(0)}
                </span>
                <div className="record-main">
                  <strong>{m.address}</strong>
                  <span className="meta muted small">
                    <span>{PROVIDERS[m.provider].name}</span>
                    {m.label && <span>{m.label}</span>}
                    <span className={m.watching ? 'status on' : 'status'}>{m.watching ? 'Watching' : 'Not watching'}</span>
                  </span>
                </div>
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
              </li>
            ))}
          </ul>
          {!!list.data?.length && <p className="muted small">A mailbox is watched while it has a tracked conversation that isn’t paused.</p>}
        </section>
        <form className="panel side" onSubmit={submit}>
          <h2>Add a mailbox</h2>
          <Segmented
            label="Provider"
            value={provider}
            onChange={setProvider}
            options={(Object.keys(PROVIDERS) as Mailbox['provider'][]).map((id) => [id, PROVIDERS[id].name] as const)}
          />
          <Field label="Email address">
            <input type="email" value={address} onChange={(e) => setAddress(e.target.value)} required />
          </Field>
          <Field label={PROVIDERS[provider].password} hint={PROVIDERS[provider].hint}>
            <input type="password" value={appPassword} onChange={(e) => setAppPassword(e.target.value)} autoComplete="off" required />
          </Field>
          <Field label="Label (optional)">
            <input value={label} maxLength={64} placeholder="Work, Family…" onChange={(e) => setLabel(e.target.value)} />
          </Field>
          <Alert>{add.error}</Alert>
          <button type="submit" className="primary" disabled={add.busy}>
            {add.busy ? 'Testing the login…' : 'Add mailbox'}
          </button>
        </form>
      </div>
    </Page>
  );
}
