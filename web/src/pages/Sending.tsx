/** What governs tokens that send (SPEC §5.5), on the API access screen. All of it uses the session: no token can. */
import { useState, type FormEvent } from 'react';
import { session } from '../api.js';
import type { Recipient, SendTo, SentByToken } from '../types.js';
import { Alert, Confirm, Skeleton, fullDate, notify, useAction, useLoad } from '../ui.js';

export const SEND_CHOICES: readonly (readonly [SendTo, title: string, hint: string])[] = [
  ['none', 'Can’t send', 'It writes drafts and asks you to send them'],
  ['approved', 'Only to approved recipients', 'It sends without asking you, to addresses you approved'],
  ['anyone', 'To anyone', 'It sends without asking you, to any address'],
];

/** On a token in a list. Nothing for a token that can't send. */
export function SendTag({ sendTo }: { sendTo: SendTo }) {
  return sendTo === 'none' ? null : <span className="tag">{sendTo === 'anyone' ? 'Sends to anyone' : 'Sends to approved recipients'}</span>;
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
      notify('Recipient approved');
      list.reload();
    });
  };

  return (
    <section className="section">
      <h2>Approved recipients</h2>
      <p className="muted">The only addresses that “approved recipients” tokens can send to. Only you can change this list.</p>
      <form className="row" onSubmit={add}>
        <input type="email" aria-label="Address to approve" placeholder="name@example.com" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} required />
        <button type="submit" disabled={action.busy}>
          Approve
        </button>
      </form>
      <Alert>{action.error ?? list.error}</Alert>
      {!list.data && !list.error && <Skeleton rows={2} label="Loading approved recipients" />}
      {list.data?.length === 0 && <p className="muted">Nobody yet.</p>}
      <ul className="records">
        {list.data?.map((r) => (
          <li key={r.id}>
            <div className="record-main">
              <strong>{r.email}</strong>
            </div>
            <Confirm
              label="Remove"
              confirm="Stop sending to them"
              disabled={action.busy}
              onConfirm={() =>
                void action.run(async () => {
                  await session('DELETE', `/me/recipients/${r.id}`);
                  notify('Recipient removed');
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

const OUTCOMES = { sent: 'Sent', failed: 'Not sent', unknown: 'Not confirmed: check the Sent folder' } as const;

export function SendLog() {
  const list = useLoad(async () => (await session<{ items: SentByToken[] }>('GET', '/me/send-log')).items, 'send-log');
  return (
    <section className="section">
      <h2>Sent by your tokens</h2>
      <Alert>{list.error}</Alert>
      {!list.data && !list.error && <Skeleton rows={2} label="Loading what your tokens sent" />}
      {list.data?.length === 0 && <p className="muted">Nothing yet. Every message a token sends is listed here, and no token can change the list.</p>}
      <ul className="records">
        {list.data?.map((m) => (
          <li key={m.id}>
            <div className="record-main">
              <strong>{m.subject || '(no subject)'}</strong>
              <span className="meta muted small">
                <span>To {[...m.to, ...m.cc].join(', ')}</span>
                {m.bcc.length > 0 && <span>Bcc {m.bcc.join(', ')}</span>}
                {m.attachments.length > 0 && <span>Attached {m.attachments.join(', ')}</span>}
              </span>
              <span className="meta muted small">
                <span>{OUTCOMES[m.outcome]}</span>
                <span>{fullDate(m.at)}</span>
                <span>From {m.from}</span>
                <span>By {m.tokenName}</span>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
