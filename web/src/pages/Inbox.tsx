import { useState, type KeyboardEvent } from 'react';
import { download, mail } from '../api.js';
import type { Mailbox, Message, Reply, Summary } from '../types.js';
import { Alert, Page, displayName, emailOf, message as messageOf, notify, useAction, useLoad, when } from '../ui.js';

/** How many of the newest messages are loaded per mailbox. */
const PER_MAILBOX = 30;

interface Account {
  box: Mailbox;
  items: Summary[];
  error?: string;
}

const keyOf = (m: Summary) => `${m.mailboxId}/${m.folder}/${m.uid}`;
const urlOf = (m: Summary, markSeen: boolean) =>
  `/mailboxes/${m.mailboxId}/messages/${m.uid}?folder=${encodeURIComponent(m.folder)}&markSeen=${markSeen}`;

export function Inbox({ onReply }: { onReply: (reply: Reply) => void }) {
  const [unread, setUnread] = useState(false);
  const [search, setSearch] = useState('');
  /** A mailbox id, or 'all'. */
  const [folder, setFolder] = useState('all');
  const [closed, setClosed] = useState<string[]>([]);
  const [selected, setSelected] = useState<string>();
  /** Phones show either the list or one message. */
  const [reading, setReading] = useState(false);
  const [seen, setSeen] = useState<string[]>([]);

  // Each mailbox is loaded on its own, so a busy one can't push another out of the list.
  const list = useLoad<Account[]>(async () => {
    const boxes = (await mail<{ items: Mailbox[] }>('GET', '/mailboxes')).items;
    return Promise.all(
      boxes.map(async (box) => {
        try {
          const res = await mail<{ items: Summary[] }>('GET', `/mailboxes/${box.id}/messages?limit=${PER_MAILBOX}&unread=${unread}`);
          return { box, items: res.items };
        } catch (err) {
          return { box, items: [], error: messageOf(err) };
        }
      }),
    );
  }, String(unread));

  const isSeen = (m: Summary) => m.seen || seen.includes(keyOf(m));
  const needle = search.trim().toLowerCase();
  const accounts = (list.data ?? []).map((a) => ({
    ...a,
    unreadCount: a.items.filter((m) => !isSeen(m)).length,
    items: needle ? a.items.filter((m) => `${m.subject} ${m.from.join(' ')}`.toLowerCase().includes(needle)) : a.items,
  }));
  const shown = folder === 'all' ? accounts : accounts.filter((a) => a.box.id === folder);
  const visible = shown.flatMap((a) => (folder === 'all' && closed.includes(a.box.id) ? [] : a.items));
  const current = visible.find((m) => keyOf(m) === selected) ?? visible[0];
  const box = accounts.find((a) => a.box.id === current?.mailboxId)?.box;
  const totalUnread = accounts.reduce((n, a) => n + a.unreadCount, 0);

  const open = (m: Summary) => {
    setSelected(keyOf(m));
    setReading(true);
  };

  /** Up and down move through the messages, like in a desktop client. */
  const arrows = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step || !current) return;
    event.preventDefault();
    const next = visible[visible.findIndex((m) => keyOf(m) === keyOf(current)) + step];
    if (!next) return;
    setSelected(keyOf(next));
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-key="${CSS.escape(keyOf(next))}"]`)?.focus();
  };

  const folderButton = (id: string, name: string, count: number, hint?: string) => (
    <button type="button" key={id} aria-current={folder === id} title={hint} onClick={() => (setFolder(id), setReading(false))}>
      <span className="name">{name}</span>
      {count > 0 && <span className="badge">{count}</span>}
    </button>
  );

  return (
    <Page
      title="Inbox"
      subtitle={list.data ? `${totalUnread} unread · newest ${PER_MAILBOX} per mailbox` : 'Loading your mail…'}
      actions={
        <>
          <input type="search" placeholder="Filter by sender or subject" aria-label="Filter these messages by sender or subject" value={search} onChange={(e) => setSearch(e.target.value)} />
          <button type="button" aria-pressed={unread} onClick={() => setUnread(!unread)}>
            Unread only
          </button>
          <button type="button" onClick={() => (setSeen([]), list.reload())}>
            Refresh
          </button>
          <a className="button primary" href="#/drafts/new">
            New draft
          </a>
        </>
      }
    >
      <Alert>{list.error}</Alert>
      {!list.data && !list.error && <p className="empty muted">Loading your mail…</p>}
      {list.data && list.data.length === 0 && (
        <p className="empty">
          No mailbox connected yet. <a href="#/mailboxes">Add one</a>.
        </p>
      )}
      {list.data && list.data.length > 0 && (
        <div className={reading ? 'mail reading' : 'mail'}>
          <nav className="folders" aria-label="Mailboxes">
            {folderButton('all', 'All inboxes', totalUnread)}
            {accounts.map((a) => folderButton(a.box.id, a.box.address, a.unreadCount, a.box.label ?? undefined))}
          </nav>
          <div className="list" onKeyDown={arrows}>
            {shown.map((a) => {
              const collapsed = folder === 'all' && closed.includes(a.box.id);
              return (
                <section key={a.box.id}>
                  {folder === 'all' && (
                    <button
                      type="button"
                      className="account"
                      aria-expanded={!collapsed}
                      onClick={() => setClosed(collapsed ? closed.filter((id) => id !== a.box.id) : [...closed, a.box.id])}
                    >
                      <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                      <span className="name">{a.box.address}</span>
                      {a.unreadCount > 0 && <span className="badge">{a.unreadCount}</span>}
                    </button>
                  )}
                  {!collapsed && (
                    <>
                      <Alert>{a.error}</Alert>
                      {!a.error && a.items.length === 0 && (
                        <p className="muted pad">{needle ? 'Nothing matches.' : unread ? 'No unread mail.' : 'No mail here.'}</p>
                      )}
                      {a.items.map((m) => (
                        <button
                          type="button"
                          key={keyOf(m)}
                          data-key={keyOf(m)}
                          aria-current={current && keyOf(m) === keyOf(current)}
                          className={isSeen(m) ? 'message' : 'message unread'}
                          onClick={() => open(m)}
                        >
                          <span className="line">
                            <span className="who">{displayName(m.from[0] ?? 'Unknown')}</span>
                            <span className="muted small">{when(m.date)}</span>
                          </span>
                          <span className="subject">{m.subject || '(no subject)'}</span>
                        </button>
                      ))}
                    </>
                  )}
                </section>
              );
            })}
          </div>
          {current ? (
            <Reader
              key={keyOf(current)}
              summary={{ ...current, seen: isSeen(current) }}
              box={box?.address ?? ''}
              onReply={onReply}
              onBack={() => setReading(false)}
              onRead={() => setSeen((keys) => [...keys, keyOf(current)])}
            />
          ) : (
            <div className="detail">
              <p className="muted">No message selected.</p>
            </div>
          )}
        </div>
      )}
    </Page>
  );
}

function Reader(props: { summary: Summary; box: string; onReply: (reply: Reply) => void; onBack: () => void; onRead: () => void }) {
  const { summary } = props;
  const message = useLoad(() => mail<Message>('GET', urlOf(summary, false)), keyOf(summary));
  const action = useAction();
  const [tracked, setTracked] = useState(false);
  const from = summary.from[0] ?? '';

  return (
    <article className="detail">
      <button type="button" className="back" onClick={props.onBack}>
        ← Back to the list
      </button>
      <div>
        <h2>{summary.subject || '(no subject)'}</h2>
        <span className="muted small">
          {from} to {props.box} · {when(summary.date)}
        </span>
      </div>
      <div className="row">
        <button
          type="button"
          className="primary"
          onClick={() =>
            props.onReply({
              mailboxId: summary.mailboxId,
              to: emailOf(from),
              subject: /^re:/i.test(summary.subject) ? summary.subject : `Re: ${summary.subject}`,
              messageId: summary.messageId,
            })
          }
        >
          Reply as draft
        </button>
        {summary.messageId && (
          <button
            type="button"
            disabled={action.busy || tracked}
            onClick={() =>
              void action.run(async () => {
                await mail('POST', '/threads', { mailboxId: summary.mailboxId, messageId: summary.messageId });
                setTracked(true);
                notify('Conversation tracked');
              })
            }
          >
            {tracked ? 'Tracked' : 'Track conversation'}
          </button>
        )}
        {!summary.seen && (
          <button
            type="button"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await mail('GET', urlOf(summary, true));
                props.onRead();
                notify('Marked as read');
              })
            }
          >
            Mark read
          </button>
        )}
      </div>
      <Alert>{action.error ?? message.error}</Alert>
      {!message.data && !message.error && <p className="muted">Loading…</p>}
      {message.data && <p className="body">{message.data.text}</p>}
      {message.data && message.data.attachments.length > 0 && (
        <div className="row">
          {message.data.attachments.map((a, i) => (
            <button
              type="button"
              key={i}
              title="Download"
              disabled={action.busy}
              onClick={() =>
                void action.run(() =>
                  download(
                    `/mailboxes/${message.data!.mailboxId}/messages/${message.data!.uid}/attachments/${a.index}?folder=${encodeURIComponent(message.data!.folder)}`,
                    a.filename ?? 'attachment',
                  ),
                )
              }
            >
              {a.filename ?? a.contentType} · {Math.ceil(a.size / 1024)} KB ↓
            </button>
          ))}
        </div>
      )}
    </article>
  );
}
