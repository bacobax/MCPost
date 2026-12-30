/** What governs tokens that send (SPEC §5.5), on the API access screen. All of it uses the session: no token can. */
import { useState, type FormEvent } from 'react';
import { session } from '../api.js';
import { tr } from '../lang.js';
import type { Recipient, SendTo, SentByToken } from '../types.js';
import { Alert, Confirm, Skeleton, fullDate, noSubject, notify, useAction, useLoad } from '../ui.js';

export const sendChoices = (): readonly (readonly [SendTo, title: string, hint: string])[] => [
  ['none', tr('Non può inviare', 'Can’t send'), tr('Scrive bozze e ti chiede di inviarle', 'It writes drafts and asks you to send them')],
  ['approved', tr('Solo ai destinatari approvati', 'Only to approved recipients'), tr('Invia senza chiedertelo, agli indirizzi che hai approvato', 'It sends without asking you, to addresses you approved')],
  ['anyone', tr('A chiunque', 'To anyone'), tr('Invia senza chiedertelo, a qualsiasi indirizzo', 'It sends without asking you, to any address')],
];

/** On a token in a list. Nothing for a token that can't send. */
export function SendTag({ sendTo }: { sendTo: SendTo }) {
  return sendTo === 'none' ? null : <span className="tag">{sendTo === 'anyone' ? tr('Invia a chiunque', 'Sends to anyone') : tr('Invia ai destinatari approvati', 'Sends to approved recipients')}</span>;
}

export function Recipients() {
  const list = useLoad(async () => (await session<{ items: Recipient[] }>('GET', '/me/recipients')).items, 'recipients');
  const [email, setEmail] = useState('');
  const action = useAction();

  const add = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      await session('POST', '/me/recipients', { email });
      setEmail('');
      notify(tr('Destinatario approvato', 'Recipient approved'));
      list.reload();
    });
  };

  return (
    <section className="section">
      <h2>{tr('Destinatari approvati', 'Approved recipients')}</h2>
      <p className="muted">{tr('Gli unici indirizzi a cui possono inviare i token limitati ai “destinatari approvati”. Solo tu puoi modificare questo elenco.', 'The only addresses that “approved recipients” tokens can send to. Only you can change this list.')}</p>
      <form className="row" onSubmit={add}>
        <input type="email" aria-label={tr('Indirizzo da approvare', 'Address to approve')} placeholder={tr('nome@esempio.it', 'name@example.com')} value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} required />
        <button type="submit" disabled={action.busy}>
          {tr('Approva', 'Approve')}
        </button>
      </form>
      <Alert>{action.error ?? list.error}</Alert>
      {!list.data && !list.error && <Skeleton rows={2} label={tr('Caricamento dei destinatari approvati', 'Loading approved recipients')} />}
      {list.data?.length === 0 && <p className="muted">{tr('Ancora nessuno.', 'Nobody yet.')}</p>}
      <ul className="records">
        {list.data?.map((r) => (
          <li key={r.id}>
            <div className="record-main">
              <strong>{r.email}</strong>
            </div>
            <Confirm
              label={tr('Rimuovi', 'Remove')}
              confirm={tr('Non inviare più qui', 'Stop sending to them')}
              disabled={action.busy}
              onConfirm={() =>
                void action.run(async () => {
                  await session('DELETE', `/me/recipients/${r.id}`);
                  notify(tr('Destinatario rimosso', 'Recipient removed'));
                  list.reload();
                })
              }
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

const outcomes = () => ({ sent: tr('Inviato', 'Sent'), failed: tr('Non inviato', 'Not sent'), unknown: tr('Non confermato: controlla la posta inviata', 'Not confirmed: check the Sent folder') }) as const;

export function SendLog() {
  const list = useLoad(async () => (await session<{ items: SentByToken[] }>('GET', '/me/send-log')).items, 'send-log');
  return (
    <section className="section">
      <h2>{tr('Inviati dai tuoi token', 'Sent by your tokens')}</h2>
      <Alert>{list.error}</Alert>
      {!list.data && !list.error && <Skeleton rows={2} label={tr('Caricamento dei messaggi inviati dai tuoi token', 'Loading what your tokens sent')} />}
      {list.data?.length === 0 && <p className="muted">{tr('Ancora niente. Ogni messaggio inviato da un token compare qui, e nessun token può modificare l’elenco.', 'Nothing yet. Every message a token sends is listed here, and no token can change the list.')}</p>}
      <ul className="records">
        {list.data?.map((m) => (
          <li key={m.id}>
            <div className="record-main">
              <strong>{m.subject || noSubject()}</strong>
              <span className="meta muted small">
                <span>{tr('A', 'To')} {[...m.to, ...m.cc].join(', ')}</span>
                {m.bcc.length > 0 && <span>{tr('Ccn', 'Bcc')} {m.bcc.join(', ')}</span>}
                {m.attachments.length > 0 && <span>{tr('Allegati:', 'Attached')} {m.attachments.join(', ')}</span>}
              </span>
              <span className="meta muted small">
                <span>{outcomes()[m.outcome]}</span>
                <span>{fullDate(m.at)}</span>
                <span>{tr('Da', 'From')} {m.from}</span>
                <span>{tr('Token:', 'By')} {m.tokenName}</span>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
