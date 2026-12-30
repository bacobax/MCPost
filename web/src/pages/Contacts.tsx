import { useRef, useState, type FormEvent } from 'react';
import { mail, session } from '../api.js';
import { Icon } from '../icons.js';
import { tr } from '../lang.js';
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
      notify(saved.created ? tr('Contatto aggiunto', 'Contact added') : saved.previousEmail ? tr(`Indirizzo cambiato, prima era ${saved.previousEmail}`, `Address changed from ${saved.previousEmail}`) : tr('Contatto salvato', 'Contact saved'));
      list.reload();
    });
  };

  return (
    <Page title={tr('Contatti', 'Contacts')} subtitle={tr('Di chi è ogni indirizzo, così i tuoi assistenti trovano le persone per nome.', 'Whose address is whose, so your assistants can find people by name.')}>
      <div className="columns">
        <section className="section grow">
          <h2>{tr('I tuoi contatti', 'Your contacts')}</h2>
          <label className="searchbox">
            <Icon name="search" />
            <input type="search" value={query} maxLength={200} placeholder={tr('Cerca un nome o un indirizzo', 'Find a name or address')} aria-label={tr('Cerca un contatto', 'Find a contact')} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <Alert>{list.error ?? remove.error ?? approve.error}</Alert>
          {!list.data && !list.error && <Skeleton rows={3} label={tr('Caricamento dei contatti', 'Loading contacts')} />}
          {list.data?.items.length === 0 && (
            <p className="muted">{search ? tr('Nessun contatto corrisponde.', 'No contact matches.') : tr('Ancora nessuno. Aggiungine uno con il modulo, o chiedi a un assistente di ricordare un indirizzo.', 'None yet. Add one with the form, or ask an assistant to remember an address.')}</p>
          )}
          <ul className="records">
            {list.data?.items.map((c) => (
              <li key={c.id}>
                <Avatar who={`${c.name} <${c.email}>`} />
                <div className="record-main">
                  <strong>{c.name}</strong>
                  <span className="meta muted small">
                    <span>{c.email}</span>
                    {c.approved && <span className="status on">{tr('Gli assistenti possono inviare qui', 'Assistants may send here')}</span>}
                  </span>
                </div>
                <span className="record-actions">
                  {!c.approved && (
                    <Confirm
                      label={tr('Consenti l’invio', 'Allow sending')}
                      confirm={tr(`Consenti agli assistenti di inviare a ${c.email}`, `Let assistants send to ${c.email}`)}
                      tone="plain"
                      disabled={approve.busy}
                      onConfirm={() =>
                        void approve.run(async () => {
                          await session('POST', '/me/recipients', { email: c.email });
                          notify(tr('Destinatario approvato. Puoi rimuoverlo da Accesso API.', 'Recipient approved. Remove them under API access.'));
                          list.reload();
                        })
                      }
                    />
                  )}
                  <button
                    type="button"
                    className="quiet"
                    aria-label={tr(`Modifica l’indirizzo di ${c.name}`, `Change the address of ${c.name}`)}
                    onClick={() => {
                      setName(c.name);
                      setEmail(c.email);
                      emailInput.current?.focus();
                    }}
                  >
                    {tr('Modifica', 'Change')}
                  </button>
                  <Confirm
                    label={tr('Elimina', 'Delete')}
                    confirm={tr('Elimina contatto', 'Delete contact')}
                    disabled={remove.busy}
                    onConfirm={() =>
                      void remove.run(async () => {
                        await mail('DELETE', `/contacts/${c.id}`);
                        notify(tr('Contatto eliminato', 'Contact deleted'));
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
              {tr(
                `Mostrati ${list.data.items.length} su ${list.data.total}. Cerca per trovare gli altri.`,
                `Showing ${list.data.items.length} of ${list.data.total}. Search to find the others.`,
              )}
            </p>
          )}
        </section>
        <form className="panel side" onSubmit={submit}>
          <h2>{tr('Aggiungi o modifica un contatto', 'Add or change a contact')}</h2>
          <Field label={tr('Nome', 'Name')} hint={tr('Nome completo o soprannome. Salvando un nome che hai già ne cambi l’indirizzo.', 'A full name or a nickname. Saving a name you already have changes its address.')}>
            <input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label={tr('Indirizzo email', 'Email address')}>
            <input ref={emailInput} type="email" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
          <Alert>{save.error}</Alert>
          <button type="submit" className="primary" disabled={save.busy}>
            {tr('Salva contatto', 'Save contact')}
          </button>
        </form>
      </div>
    </Page>
  );
}
