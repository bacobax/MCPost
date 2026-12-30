import { useState } from 'react';
import { mail } from '../api.js';
import { Icon } from '../icons.js';
import { tr } from '../lang.js';
import type { Mailbox, Reply, Thread, ThreadSummary } from '../types.js';
import { Alert, Avatar, Confirm, Empty, Segmented, Skeleton, displayName, emailOf, fullDate, noSubject, useAction, useLoad, when } from '../ui.js';

const FILTERS = { all: '', unread: '?unreadOnly=true', paused: '?status=paused' } as const;
const count = (n: number) => `${n} ${n === 1 ? tr('messaggio', 'message') : tr('messaggi', 'messages')}`;

export function Threads({ onReply }: { onReply: (reply: Reply) => void }) {
  const [filter, setFilter] = useState<keyof typeof FILTERS>('all');
  const [selected, setSelected] = useState<string>();
  /** Phones show either the list or one conversation. */
  const [reading, setReading] = useState(false);
  const list = useLoad(async () => (await mail<{ items: ThreadSummary[] }>('GET', `/threads${FILTERS[filter]}`)).items, filter);
  const items = list.data ?? [];
  const current = items.find((t) => t.id === selected) ?? items[0];

  return (
    <div className={reading ? 'split reading' : 'split'}>
      <section className="list-pane" aria-label={tr('Conversazioni seguite', 'Tracked conversations')}>
        <header className="list-head">
          <div className="title">
            <h1>{tr('Seguite', 'Tracked')}</h1>
            <button type="button" className="quiet icon-only" aria-label={tr('Aggiorna', 'Refresh')} title={tr('Aggiorna', 'Refresh')} onClick={list.reload}>
              <Icon name="refresh" />
            </button>
          </div>
          <p className="muted small">{tr('Le nuove risposte si aggiungono da sole.', 'New replies are added by themselves.')}</p>
          <Segmented
            label={tr('Quali conversazioni', 'Which conversations')}
            value={filter}
            onChange={setFilter}
            options={[
              ['all', tr('Tutte', 'All')],
              ['unread', tr('Non lette', 'Unread')],
              ['paused', tr('In pausa', 'Paused')],
            ]}
          />
        </header>
        <div className="list">
          <Alert>{list.error}</Alert>
          {!list.data && !list.error && <Skeleton label={tr('Caricamento delle conversazioni', 'Loading conversations')} />}
          {list.data && items.length === 0 && <p className="muted pad">{filter === 'all' ? tr('Non segui ancora nessuna conversazione.', 'No conversation tracked yet.') : filter === 'unread' ? tr('Nessuna conversazione non letta.', 'No unread conversation.') : tr('Nessuna conversazione in pausa.', 'No paused conversation.')}</p>}
          {items.map((t) => (
            <button
              type="button"
              key={t.id}
              aria-current={t.id === current?.id}
              className={t.unread ? 'row-item unread' : 'row-item'}
              onClick={() => (setSelected(t.id), setReading(true))}
            >
              <span className="who">
                {t.unread && <span className="dot" role="img" aria-label={tr('Non letta', 'Unread')} />}
                <span className="name">{t.participants.map(displayName).join(', ')}</span>
              </span>
              <span className="time">{when(t.lastActivityAt)}</span>
              <span className="subject">{t.subject || noSubject()}</span>
              <span className="preview">
                {count(t.messageCount)}
                {t.status === 'paused' && <span className="tag">{tr('In pausa', 'Paused')}</span>}
              </span>
            </button>
          ))}
        </div>
      </section>
      <section className="detail-pane" aria-label={tr('Conversazione', 'Conversation')}>
        {current ? (
          <Conversation key={current.id} summary={current} onChange={list.reload} onReply={onReply} onBack={() => setReading(false)} />
        ) : list.data ? (
          <Empty icon="thread" title={filter === 'all' ? tr('Segui una conversazione', 'Follow a conversation') : tr('Qui non c’è niente', 'Nothing here')}>
            {filter === 'all' ? (
              <>
                {tr('Apri un messaggio nella', 'Open a message in the')} <a href="#/inbox">{tr('posta in arrivo', 'inbox')}</a>{' '}
                {tr('e scegli “Segui”. Le risposte si raccoglieranno qui.', 'and choose “Track”. Replies will collect here.')}
              </>
            ) : (
              tr('Scegli “Tutte” per vedere ogni conversazione seguita.', 'Choose “All” to see every tracked conversation.')
            )}
          </Empty>
        ) : null}
      </section>
    </div>
  );
}

function Conversation(props: { summary: ThreadSummary; onChange: () => void; onReply: (reply: Reply) => void; onBack: () => void }) {
  const { summary } = props;
  // messageCount in the key: a refreshed list with a new message loads it.
  const thread = useLoad(() => mail<Thread>('GET', `/threads/${summary.id}`), `${summary.id}/${summary.messageCount}`);
  const action = useAction();
  const change = (request: () => Promise<unknown>) =>
    void action.run(async () => {
      await request();
      props.onChange();
    });
  const mailboxes = useLoad(async () => (await mail<{ items: Mailbox[] }>('GET', '/mailboxes')).items, 'mailboxes');
  const messages = thread.data?.messages ?? [];
  const last = messages.at(-1);
  const own = mailboxes.data?.find((m) => m.id === summary.mailboxId)?.address.toLowerCase();
  const isOwn = (who: string) => emailOf(who).toLowerCase() === own;
  /** The newest sender who isn't this mailbox; if every message is ours, who the last one was written to. */
  const from = messages.map((m) => m.from[0] ?? '').findLast((a) => a && !isOwn(a));
  const replyTo = emailOf(from ?? last?.to[0] ?? '');

  return (
    <>
      <div className="toolbar">
        <button type="button" className="quiet icon-only back" aria-label={tr('Torna all’elenco', 'Back to the list')} onClick={props.onBack}>
          <Icon name="back" />
        </button>
        <button
          type="button"
          className="primary"
          disabled={!last || !own}
          onClick={() =>
            props.onReply({
              mailboxId: summary.mailboxId,
              to: replyTo,
              subject: /^re:/i.test(last!.subject) ? last!.subject : `Re: ${last!.subject}`,
              messageId: last!.messageId,
            })
          }
        >
          <Icon name="reply" />
          {tr('Rispondi', 'Reply')}
        </button>
        <span className="spacer" />
        {summary.unread && (
          <button type="button" className="quiet tool" title={tr('Segna come letta', 'Mark as read')} disabled={action.busy} onClick={() => change(() => mail('PATCH', `/threads/${summary.id}`, { unread: false }))}>
            <Icon name="open" />
            <span>{tr('Segna come letta', 'Mark read')}</span>
          </button>
        )}
        <button
          type="button"
          className="quiet tool"
          title={summary.status === 'active' ? tr('Metti in pausa: non aggiungere nuove risposte', 'Pause: stop adding new replies') : tr('Riprendi ad aggiungere le nuove risposte', 'Resume adding new replies')}
          disabled={action.busy}
          onClick={() => change(() => mail('PATCH', `/threads/${summary.id}`, { status: summary.status === 'active' ? 'paused' : 'active' }))}
        >
          <Icon name={summary.status === 'active' ? 'pause' : 'play'} />
          <span>{summary.status === 'active' ? tr('Metti in pausa', 'Pause') : tr('Riprendi', 'Resume')}</span>
        </button>
        <Confirm label={tr('Non seguire più', 'Untrack')} icon="close" confirm={tr('Elimina la copia salvata', 'Delete the stored copy')} disabled={action.busy} onConfirm={() => change(() => mail('DELETE', `/threads/${summary.id}`))} />
      </div>
      <article className="reading-column">
        <Alert>{action.error ?? thread.error}</Alert>
        <h2 className="subject-line">{summary.subject || noSubject()}</h2>
        {!thread.data && !thread.error && <Skeleton rows={4} label={tr('Caricamento della conversazione', 'Loading the conversation')} />}
        <ol className="exchange">
          {messages.map((m, i) => {
            const who = m.from[0] ?? tr('Sconosciuto', 'Unknown');
            const mine = isOwn(who);
            return (
              <li className={mine ? 'turn mine' : 'turn'} key={m.messageId ?? i}>
                <header className="sender">
                  <Avatar who={who} />
                  <div>
                    <strong>{mine ? tr('Tu', 'You') : displayName(who)}</strong>
                    <span className="muted small">{emailOf(who)}</span>
                  </div>
                  <time className="muted small">{fullDate(m.date)}</time>
                </header>
                <p className="letter">{m.text}</p>
              </li>
            );
          })}
        </ol>
      </article>
    </>
  );
}
