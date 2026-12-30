import { useEffect, useState, type KeyboardEvent as ListKeyEvent } from 'react';
import { ApiError, download, mail } from '../api.js';
import { Icon } from '../icons.js';
import { tr } from '../lang.js';
import type { Mailbox, Message, Organized, Reply, Summary } from '../types.js';
import { Alert, Avatar, Empty, Segmented, Skeleton, displayName, emailOf, fullDate, message as messageOf, noSubject, notify, size, useAction, useLoad, when } from '../ui.js';

/** How many of the newest messages are loaded per mailbox. */
const PER_MAILBOX = 30;

interface Account {
  box: Mailbox;
  items: Summary[];
  error?: unknown;
}

const keyOf = (m: Summary) => `${m.mailboxId}/${m.folder}/${m.uid}`;
const urlOf = (m: Summary) => `/mailboxes/${m.mailboxId}/messages/${m.uid}?folder=${encodeURIComponent(m.folder)}&markSeen=false`;
/** What a mailbox is called where there is little room. */
const shortName = (box: Mailbox) => box.label || box.address.split('@')[0]!;

const refusals = (): Record<string, string> => ({
  not_found: tr('Quel messaggio è già stato spostato. Aggiorna l’elenco.', 'That message has already moved. Refresh the list.'),
  folder_not_found: tr('Questa casella non ha una cartella in cui spostarlo. Fallo dalla webmail.', 'This mailbox has no folder to move it to. Do it in webmail.'),
  refused: tr('Il provider di posta ha rifiutato di spostarlo.', 'The mail provider refused to move it.'),
  move_not_supported: tr('Questo provider di posta non può spostare i messaggi in modo sicuro. Fallo dalla webmail.', 'This mail provider can’t move messages safely. Do it in webmail.'),
});

/** Read/unread, archive, trash or move one message. Nothing is deleted for good (SPEC §4.3). */
async function organize(ref: { mailboxId: string; folder: string; uid: number }, action: 'mark_read' | 'mark_unread' | 'archive' | 'trash' | 'move', to?: string) {
  const res = await mail<Organized>('POST', '/messages/organize', {
    action,
    ...(to ? { to } : {}),
    messages: [{ mailboxId: ref.mailboxId, folder: ref.folder, uid: ref.uid }],
  }).catch((err: unknown) => {
    // A whole mailbox that can't do it is refused as a request, not per message.
    const known = err instanceof ApiError ? refusals()[err.code] : undefined;
    throw known ? new Error(known) : err;
  });
  const failed = res.errors[0];
  if (failed) throw new Error(refusals()[failed.error] ?? tr(`Non ha funzionato (${failed.error}).`, `That didn’t work (${failed.error}).`));
  return res.items[0];
}

const typing = (target: EventTarget | null) => target instanceof HTMLElement && !!target.closest('input, textarea, select, [contenteditable="true"]');

export function Inbox({ onReply }: { onReply: (reply: Reply) => void }) {
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const [search, setSearch] = useState('');
  /** A mailbox id, or 'all'. */
  const [folder, setFolder] = useState('all');
  const [closed, setClosed] = useState<string[]>([]);
  const [selected, setSelected] = useState<string>();
  /** Phones show either the list or one message. */
  const [reading, setReading] = useState(false);
  /** Read/unread as changed here, until the list is loaded again. */
  const [marked, setMarked] = useState<Record<string, boolean>>({});
  /** Archived or trashed here. Never cleared: a message that comes back has a new uid, so a new key. */
  const [gone, setGone] = useState<string[]>([]);
  const unread = filter === 'unread';

  // Each mailbox is loaded on its own, so a busy one can't push another out of the list.
  const list = useLoad<Account[]>(async () => {
    const boxes = (await mail<{ items: Mailbox[] }>('GET', '/mailboxes')).items;
    const accounts = await Promise.all(
      boxes.map(async (box) => {
        try {
          const res = await mail<{ items: Summary[] }>('GET', `/mailboxes/${box.id}/messages?limit=${PER_MAILBOX}&unread=${unread}`);
          return { box, items: res.items };
        } catch (err) {
          return { box, items: [], error: err };
        }
      }),
    );
    // The new list says what is read: only now, so nothing flickers back while it loads.
    setMarked({});
    return accounts;
  }, filter);

  const isSeen = (m: Summary) => marked[keyOf(m)] ?? m.seen;
  const needle = search.trim().toLowerCase();
  const accounts = (list.data ?? []).map((a) => {
    const here = a.items.filter((m) => !gone.includes(keyOf(m)));
    return {
      ...a,
      unreadCount: here.filter((m) => !isSeen(m)).length,
      items: needle ? here.filter((m) => `${m.subject} ${m.from.join(' ')}`.toLowerCase().includes(needle)) : here,
    };
  });
  const shown = folder === 'all' ? accounts : accounts.filter((a) => a.box.id === folder);
  const visible = shown.flatMap((a) => (folder === 'all' && closed.includes(a.box.id) ? [] : a.items));
  const current = visible.find((m) => keyOf(m) === selected) ?? visible[0];
  const box = accounts.find((a) => a.box.id === current?.mailboxId)?.box;
  const totalUnread = accounts.reduce((n, a) => n + a.unreadCount, 0);

  const open = (m: Summary) => {
    setSelected(keyOf(m));
    setReading(true);
  };

  /** The message `step` rows away from the open one, selected and scrolled to. */
  const move = (step: number) => {
    const next = current && visible[visible.findIndex((m) => keyOf(m) === keyOf(current)) + step];
    if (!next) return;
    setSelected(keyOf(next));
    const row = document.querySelector<HTMLButtonElement>(`[data-key="${CSS.escape(keyOf(next))}"]`);
    row?.focus();
    row?.scrollIntoView({ block: 'nearest' });
  };

  /** Up and down move through the messages, like in a desktop client. */
  const arrows = (event: ListKeyEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    move(step);
  };

  useEffect(() => {
    const keys = (event: globalThis.KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
      if (event.key === '/') {
        event.preventDefault();
        document.querySelector<HTMLInputElement>('.searchbox input')?.focus();
      } else if (event.key === 'j') move(1);
      else if (event.key === 'k') move(-1);
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });

  /** Takes a message out of the list, and offers to put it back. */
  const moved = async (m: Summary, action: 'archive' | 'trash') => {
    const next = visible[visible.findIndex((v) => keyOf(v) === keyOf(m)) + 1];
    const result = await organize(m, action);
    setGone((keys) => [...keys, keyOf(m)]);
    if (next) setSelected(keyOf(next));
    setReading(false);
    const done = action === 'archive' ? tr('Archiviato', 'Archived') : tr('Spostato nel cestino', 'Moved to Trash');
    const uid = result?.newUid;
    notify(
      done,
      result && uid != null
        ? {
            label: tr('Annulla', 'Undo'),
            run: () =>
              void organize({ mailboxId: m.mailboxId, folder: result.newFolder, uid }, 'move', m.folder).then(
                () => (list.reload(), notify(tr('Rimesso al suo posto', 'Put back'))),
                (err: unknown) => notify(messageOf(err)),
              ),
          }
        : undefined,
    );
  };

  const noMailbox = list.data && list.data.length === 0;

  return (
    <div className={reading ? 'split reading' : 'split'}>
      <section className="list-pane" aria-label={tr('Messaggi', 'Messages')}>
        <header className="list-head">
          <div className="title">
            <h1>{tr('Posta in arrivo', 'Inbox')}</h1>
            <button type="button" className="quiet icon-only" aria-label={tr('Controlla se c’è nuova posta', 'Check for new mail')} title={tr('Controlla se c’è nuova posta', 'Check for new mail')} onClick={list.reload}>
              <Icon name="refresh" />
            </button>
          </div>
          <label className="searchbox">
            <Icon name="search" />
            <input type="search" placeholder={tr('Filtra per mittente o oggetto', 'Filter by sender or subject')} aria-label={tr('Filtra questi messaggi per mittente o oggetto', 'Filter these messages by sender or subject')} value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          <Segmented
            label={tr('Quali messaggi', 'Which messages')}
            value={filter}
            onChange={setFilter}
            options={[
              ['all', tr('Tutti', 'All')],
              ['unread', `${tr('Non letti', 'Unread')}${totalUnread ? ` ${totalUnread}` : ''}`],
            ]}
          />
          {accounts.length > 1 && (
            <div className="chips" role="group" aria-label={tr('Casella', 'Mailbox')}>
              <button type="button" aria-pressed={folder === 'all'} onClick={() => setFolder('all')}>
                {tr('Tutte le caselle', 'Every mailbox')}
              </button>
              {accounts.map((a) => (
                <button type="button" key={a.box.id} aria-pressed={folder === a.box.id} title={a.box.address} onClick={() => setFolder(a.box.id)}>
                  {a.error !== undefined && <Icon name="alert" size={14} />}
                  <span className="name">{shortName(a.box)}</span>
                  {a.unreadCount > 0 && <span className="count">{a.unreadCount}</span>}
                </button>
              ))}
            </div>
          )}
        </header>
        <div className="list" onKeyDown={arrows}>
          <Alert>{list.error}</Alert>
          {!list.data && !list.error && <Skeleton rows={7} label={tr('Caricamento della posta', 'Loading your mail')} />}
          {shown.map((a) => {
            const collapsed = folder === 'all' && closed.includes(a.box.id);
            return (
              <section key={a.box.id}>
                {accounts.length > 1 && folder === 'all' && (
                  <button type="button" className="group-head" aria-expanded={!collapsed} onClick={() => setClosed(collapsed ? closed.filter((id) => id !== a.box.id) : [...closed, a.box.id])}>
                    <Icon name="chevron" size={14} />
                    <span className="name">{a.box.address}</span>
                  </button>
                )}
                {!collapsed && (
                  <>
                    <Alert>{a.error !== undefined && messageOf(a.error)}</Alert>
                    {a.error === undefined && a.items.length === 0 && <p className="muted pad">{needle ? tr('Nessun risultato.', 'Nothing matches.') : unread ? tr('Nessun messaggio non letto.', 'No unread mail.') : tr('Nessun messaggio qui.', 'No mail here.')}</p>}
                    {a.items.map((m) => (
                      <button
                        type="button"
                        key={keyOf(m)}
                        data-key={keyOf(m)}
                        aria-current={current && keyOf(m) === keyOf(current)}
                        className={isSeen(m) ? 'row-item' : 'row-item unread'}
                        onClick={() => open(m)}
                      >
                        <span className="who">
                          {!isSeen(m) && <span className="dot" role="img" aria-label={tr('Non letto', 'Unread')} />}
                          <span className="name">{displayName(m.from[0] ?? tr('Sconosciuto', 'Unknown'))}</span>
                        </span>
                        <span className="time">{when(m.date)}</span>
                        <span className="subject">{m.subject || noSubject()}</span>
                        {m.preview && <span className="preview">{m.preview}</span>}
                      </button>
                    ))}
                  </>
                )}
              </section>
            );
          })}
          {needle && <p className="muted pad small">{tr(`Cerca solo tra i ${PER_MAILBOX} messaggi più recenti di ogni casella.`, `Searches the newest ${PER_MAILBOX} of each mailbox.`)}</p>}
        </div>
      </section>
      <section className="detail-pane" aria-label={tr('Messaggio', 'Message')}>
        {noMailbox ? (
          <Empty icon="mailboxes" title={tr('Collega la tua prima casella', 'Connect your first mailbox')}>
            {tr('Oggi funzionano Gmail, iCloud e Aruba.', 'Gmail, iCloud and Aruba work today.')} <a href="#/mailboxes">{tr('Aggiungi una casella', 'Add a mailbox')}</a>
          </Empty>
        ) : current ? (
          <Reader
            key={keyOf(current)}
            summary={{ ...current, seen: isSeen(current) }}
            box={box?.address ?? ''}
            onReply={onReply}
            onBack={() => setReading(false)}
            onMark={(seen) => setMarked((all) => ({ ...all, [keyOf(current)]: seen }))}
            onMove={(action) => moved(current, action)}
          />
        ) : list.data ? (
          <Empty icon="open" title={tr('Nessun messaggio da mostrare', 'No message to show')}>
            {needle ? tr('Svuota il filtro per vedere gli altri.', 'Clear the filter to see the rest.') : tr('La nuova posta compare quando controlli di nuovo.', 'New mail shows up when you check again.')}
          </Empty>
        ) : null}
      </section>
    </div>
  );
}

function Reader(props: {
  summary: Summary;
  box: string;
  onReply: (reply: Reply) => void;
  onBack: () => void;
  onMark: (seen: boolean) => void;
  onMove: (action: 'archive' | 'trash') => Promise<void>;
}) {
  const { summary } = props;
  // Held back a moment: walking down the list with the keyboard shouldn't fetch every message.
  const message = useLoad(() => mail<Message>('GET', urlOf(summary)), keyOf(summary), 180);
  const action = useAction();
  const [tracked, setTracked] = useState(false);
  const from = summary.from[0] ?? '';

  return (
    <>
      <div className="toolbar">
        <button type="button" className="quiet icon-only back" aria-label={tr('Torna all’elenco', 'Back to the list')} onClick={props.onBack}>
          <Icon name="back" />
        </button>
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
          <Icon name="reply" />
          {tr('Rispondi', 'Reply')}
        </button>
        <span className="spacer" />
        {summary.messageId && (
          <button
            type="button"
            className="quiet tool"
            title={tr('Segui questa conversazione: le nuove risposte si aggiungono da sole', 'Follow this conversation: new replies are added by themselves')}
            disabled={action.busy || tracked}
            onClick={() =>
              void action.run(async () => {
                await mail('POST', '/threads', { mailboxId: summary.mailboxId, messageId: summary.messageId });
                setTracked(true);
                notify(tr('Ora segui la conversazione', 'Conversation tracked'));
              })
            }
          >
            <Icon name={tracked ? 'check' : 'bookmark'} />
            <span>{tracked ? tr('Seguita', 'Tracked') : tr('Segui', 'Track')}</span>
          </button>
        )}
        <button
          type="button"
          className="quiet tool"
          title={summary.seen ? tr('Segna come non letto', 'Mark as unread') : tr('Segna come letto', 'Mark as read')}
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              await organize(summary, summary.seen ? 'mark_unread' : 'mark_read');
              props.onMark(!summary.seen);
            })
          }
        >
          <Icon name={summary.seen ? 'unread' : 'open'} />
          <span>{summary.seen ? tr('Segna non letto', 'Mark unread') : tr('Segna letto', 'Mark read')}</span>
        </button>
        <button type="button" className="quiet tool" title={tr('Archivia', 'Archive')} disabled={action.busy} onClick={() => void action.run(() => props.onMove('archive'))}>
          <Icon name="archive" />
          <span>{tr('Archivia', 'Archive')}</span>
        </button>
        <button type="button" className="quiet tool" title={tr('Sposta nel cestino', 'Move to Trash')} disabled={action.busy} onClick={() => void action.run(() => props.onMove('trash'))}>
          <Icon name="trash" />
          <span>{tr('Cestina', 'Trash')}</span>
        </button>
      </div>
      <article className="reading-column">
        <Alert>{action.error ?? message.error}</Alert>
        <h2 className="subject-line">{summary.subject || noSubject()}</h2>
        <header className="sender">
          <Avatar who={from} />
          <div>
            <strong>{displayName(from) || tr('Sconosciuto', 'Unknown')}</strong>
            {/* The real address stays visible: a display name can claim to be anyone. */}
            <span className="muted">{emailOf(from)}</span>
            <span className="muted small">{tr('a', 'to')} {props.box}</span>
          </div>
          <time className="muted small">{fullDate(summary.date)}</time>
        </header>
        {!message.data && !message.error && <Skeleton rows={4} label={tr('Caricamento del messaggio', 'Loading the message')} />}
        {message.data && <p className="letter">{message.data.text}</p>}
        {message.data && message.data.attachments.length > 0 && (
          <div className="files">
            {message.data.attachments.map((a, i) => (
              <button
                type="button"
                key={i}
                className="file"
                title={tr('Scarica', 'Download')}
                disabled={action.busy}
                onClick={() =>
                  void action.run(() =>
                    download(
                      `/mailboxes/${message.data!.mailboxId}/messages/${message.data!.uid}/attachments/${a.index}?folder=${encodeURIComponent(message.data!.folder)}`,
                      a.filename ?? tr('allegato', 'attachment'),
                    ),
                  )
                }
              >
                <Icon name="clip" />
                <span className="name">{a.filename ?? a.contentType}</span>
                <span className="muted small">{size(a.size)}</span>
                <Icon name="download" />
              </button>
            ))}
          </div>
        )}
      </article>
    </>
  );
}
