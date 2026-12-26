import { useRef, useState, type FormEvent } from 'react';
import { mail, session } from '../api.js';
import { Icon } from '../icons.js';
import type { Contact, SavedContact } from '../types.js';
import { Alert, Avatar, Confirm, Field, Page, Skeleton, notify, useAction, useLoad } from '../ui.js';

const LIMIT = 200;

export function Contacts() {
  const [query, setQuery] = useState('');
  const search = query.trim();
  const list = useLoad(
    () => mail<{ items: Contact[]; total: number }>('GET', `/contacts?limit=${LIMIT}${search ? `&query=${encodeURIComponent(search)}` : ''}`),
    `contacts ${search}`,
    search ? 200 : 0,
  );
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const save = useAction();
  const remove = useAction();
  const approve = useAction();
  const emailInput = useRef<HTMLInputElement>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save.run(async () => {
      const saved = await mail<SavedContact>('PUT', '/contacts', { name, email });
      setName('');
      setEmail('');
      notify(saved.created ? 'Contact added' : saved.previousEmail ? `Address changed from ${saved.previousEmail}` : 'Contact saved');
      list.reload();
    });
  };

  return (
    <Page title="Contacts" subtitle="Whose address is whose, so your assistants can find people by name.">
      <div className="columns">
        <section className="section grow">
          <h2>Your contacts</h2>
          <label className="searchbox">
            <Icon name="search" />
            <input type="search" value={query} maxLength={200} placeholder="Find a name or address" aria-label="Find a contact" onChange={(e) => setQuery(e.target.value)} />
          </label>
          <Alert>{list.error ?? remove.error ?? approve.error}</Alert>
          {!list.data && !list.error && <Skeleton rows={3} label="Loading contacts" />}
          {list.data?.items.length === 0 && (
            <p className="muted">{search ? 'No contact matches.' : 'None yet. Add one with the form, or ask an assistant to remember an address.'}</p>
          )}
          <ul className="records">
            {list.data?.items.map((c) => (
              <li key={c.id}>
                <Avatar who={`${c.name} <${c.email}>`} />
                <div className="record-main">
                  <strong>{c.name}</strong>
                  <span className="meta muted small">
                    <span>{c.email}</span>
                    {c.approved && <span className="status on">Assistants may send here</span>}
                  </span>
                </div>
                <span className="record-actions">
                  {!c.approved && (
                    <Confirm
                      label="Allow sending"
                      confirm={`Let assistants send to ${c.email}`}
                      tone="plain"
                      disabled={approve.busy}
                      onConfirm={() =>
                        void approve.run(async () => {
                          await session('POST', '/me/recipients', { email: c.email });
                          notify('Recipient approved. Remove them under API access.');
                          list.reload();
                        })
                      }
                    />
                  )}
                  <button
                    type="button"
                    className="quiet"
                    aria-label={`Change the address of ${c.name}`}
                    onClick={() => {
                      setName(c.name);
                      setEmail(c.email);
                      emailInput.current?.focus();
                    }}
                  >
                    Change
                  </button>
                  <Confirm
                    label="Delete"
                    confirm="Delete contact"
                    disabled={remove.busy}
                    onConfirm={() =>
                      void remove.run(async () => {
                        await mail('DELETE', `/contacts/${c.id}`);
                        notify('Contact deleted');
                        list.reload();
                      })
                    }
                  />
                </span>
              </li>
            ))}
          </ul>
          {list.data && list.data.total > list.data.items.length && (
            <p className="muted small">
              Showing {list.data.items.length} of {list.data.total}. Search to find the others.
            </p>
          )}
        </section>
        <form className="panel side" onSubmit={submit}>
          <h2>Add or change a contact</h2>
          <Field label="Name" hint="A full name or a nickname. Saving a name you already have changes its address.">
            <input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label="Email address">
            <input ref={emailInput} type="email" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
          <Alert>{save.error}</Alert>
          <button type="submit" className="primary" disabled={save.busy}>
            Save contact
          </button>
        </form>
      </div>
    </Page>
  );
}
