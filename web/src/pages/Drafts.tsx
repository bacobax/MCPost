import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, download, mail, session } from '../api.js';
import { Icon } from '../icons.js';
import { tr } from '../lang.js';
import type { Draft, Mailbox, Reply } from '../types.js';
import { Alert, Confirm, CopyButton, Empty, Notice, Skeleton, mayLeave, noSubject, notify, setUnsaved, size, useAction, useLoad, when } from '../ui.js';

const MAX_RECIPIENTS = 50;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const base64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error(tr('Non è stato possibile leggere il file.', 'The file could not be read.')));
    reader.readAsDataURL(file);
  });
const split = (value: string) =>
  value
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);

interface Form {
  mailboxId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  text: string;
  keep: boolean;
}

const formOf = (d: Draft): Form => ({
  mailboxId: d.mailboxId,
  to: d.to.join(', '),
  cc: d.cc.join(', '),
  bcc: d.bcc.join(', '),
  subject: d.subject,
  text: d.text,
  keep: d.savedToProvider,
});

const blank = (reply?: Reply | null): Form => ({
  mailboxId: reply?.mailboxId ?? '',
  to: reply?.to ?? '',
  cc: '',
  bcc: '',
  subject: reply?.subject ?? '',
  text: '',
  keep: false,
});

const isWaiting = (d: Draft) => !!d.sendRequestedAt && d.status !== 'sent';
/** Where a draft sits in the list: waiting for the person, still being written, gone. */
const rank = (d: Draft) => (isWaiting(d) ? 0 : d.status === 'sent' ? 2 : 1);
const groups = () => [tr('In attesa di te', 'Waiting for you'), tr('Bozze', 'Drafts'), tr('Inviate', 'Sent')];

export function Drafts({
  reply,
  startNew,
  openId,
  onReplyUsed,
  onWaiting,
}: {
  reply: Reply | null;
  startNew: boolean;
  /** The draft a link asks for. */
  openId: string | undefined;
  onReplyUsed: () => void;
  onWaiting: (count: number) => void;
}) {
  /** A draft id, or 'new'. */
  const [selected, setSelected] = useState<string | undefined>(reply || startNew ? 'new' : openId);
  const [replying, setReplying] = useState(reply);
  /** Bumped only when the person moves to another draft, so saving and sending keep the same editor. */
  const [editor, setEditor] = useState(0);
  /** What the last save returned, and what was deleted: shown before the list has reloaded. */
  const [latest, setLatest] = useState<Draft>();
  const [deleted, setDeleted] = useState<string[]>([]);
  /** Phones show either the list or one draft. A link or a reply goes straight to the draft. */
  const [reading, setReading] = useState(!!(reply || startNew || openId));
  // Read once: coming back to this screen later shouldn't open the same reply again.
  useEffect(onReplyUsed, []);

  const list = useLoad(async () => {
    const [drafts, mailboxes] = await Promise.all([
      mail<{ items: Draft[] }>('GET', '/drafts'),
      mail<{ items: Mailbox[] }>('GET', '/mailboxes'),
    ]);
    return { drafts: drafts.items, mailboxes: mailboxes.items };
  }, 'drafts');

  // A request to send may have arrived while the window was in the background.
  useEffect(() => {
    window.addEventListener('focus', list.reload);
    return () => window.removeEventListener('focus', list.reload);
  }, [list.reload]);

  const loaded = list.data?.drafts ?? [];
  /** What was last saved here stands until the list has caught up with it. */
  const newer = (a: Draft, b: Draft) => a.rev > b.rev || (a.rev === b.rev && a.status === 'sent' && b.status !== 'sent');
  const merged =
    latest && !loaded.some((d) => d.id === latest.id)
      ? [latest, ...loaded]
      : loaded.map((d) => (d.id === latest?.id && newer(latest, d) ? latest : d));
  // The ones waiting to be sent come first, the sent ones last.
  const drafts = merged.filter((d) => !deleted.includes(d.id)).sort((a, b) => rank(a) - rank(b));
  // A linked draft that isn't there is said so: showing another one in its place could get that one sent.
  const missing = !!openId && selected === openId && !drafts.some((d) => d.id === openId);
  const draft = selected === 'new' || missing ? undefined : (drafts.find((d) => d.id === selected) ?? drafts[0]);
  const isNew = selected === 'new';
  useEffect(() => {
    if (selected === undefined && draft) setSelected(draft.id);
  }, [selected, draft?.id]);

  const waiting = drafts.filter(isWaiting).length;
  useEffect(() => {
    if (list.data) onWaiting(waiting);
  }, [!!list.data, waiting]);

  const start = () => {
    if (!mayLeave()) return;
    setReplying(null);
    setSelected('new');
    setEditor((n) => n + 1);
    setReading(true);
  };
  const open = (d: Draft) => {
    if (d.id !== draft?.id) {
      if (!mayLeave()) return;
      setSelected(d.id);
      setEditor((n) => n + 1);
    }
    setReading(true);
  };

  return (
    <div className={reading ? 'split reading' : 'split'}>
      <section className="list-pane" aria-label={tr('Bozze', 'Drafts')}>
        <header className="list-head">
          <div className="title">
            <h1>{tr('Bozze', 'Drafts')}</h1>
            <button type="button" className="quiet phone-compose" onClick={start}>
              <Icon name="plus" />
              {tr('Nuova bozza', 'New draft')}
            </button>
          </div>
          <p className="muted small">{tr('Quando un assistente chiede di inviarne una, ti aspetta qui.', 'When an assistant asks to send one, it waits here for you.')}</p>
        </header>
        <div className="list">
          <Alert>{list.error}</Alert>
          {!list.data && !list.error && <Skeleton label={tr('Caricamento delle bozze', 'Loading your drafts')} />}
          {isNew && (
            <button type="button" className="row-item" aria-current onClick={() => setReading(true)}>
              <span className="who">
                <span className="name">{tr('Nuova bozza', 'New draft')}</span>
              </span>
              <span className="preview">{tr('Non ancora salvata', 'Not saved yet')}</span>
            </button>
          )}
          {groups().map((title, group) => {
            const items = drafts.filter((d) => rank(d) === group);
            return items.length === 0 ? null : (
              <section key={group}>
                <h2 className={group === 0 ? 'group-head ask' : 'group-head'}>{title}</h2>
                {items.map((d) => (
                  <button type="button" key={d.id} className={group === 0 ? 'row-item waiting' : 'row-item'} aria-current={d.id === draft?.id} onClick={() => open(d)}>
                    <span className="who">
                      <span className="name">{d.to.join(', ') || tr('Ancora nessun destinatario', 'No recipient yet')}</span>
                    </span>
                    <span className="time">{when(d.updatedAt)}</span>
                    <span className="subject">{d.subject || noSubject()}</span>
                    <span className="preview">{d.text}</span>
                    {d.savedToProvider && group === 1 && <span className="tag">{tr('Anche nelle bozze della casella', 'Also in the mailbox’s Drafts')}</span>}
                  </button>
                ))}
              </section>
            );
          })}
        </div>
      </section>
      <section className="detail-pane" aria-label={tr('Bozza', 'Draft')}>
        {list.data && missing ? (
          <>
            <BackBar onBack={() => setReading(false)} />
            <Empty icon="alert" title={tr('Questa bozza non è qui', 'This draft isn’t here')} role="alert">
              {tr('La bozza di questo link non è qui: è stata eliminata, oppure appartiene a un altro account.', 'The draft in this link isn’t here: it was deleted, or it belongs to another account.')}
            </Empty>
          </>
        ) : list.data && (isNew || draft) ? (
          <Editor
            key={editor}
            draft={draft}
            reply={isNew ? replying : null}
            mailboxes={list.data.mailboxes}
            onBack={() => setReading(false)}
            onSaved={(next) => {
              setReplying(null);
              setLatest(next);
              setSelected(next.id);
              list.reload();
            }}
            onStale={list.reload}
            onDeleted={(id) => {
              setDeleted((ids) => [...ids, id]);
              setSelected(undefined);
              setEditor((n) => n + 1);
              setReading(false);
              list.reload();
            }}
          />
        ) : list.data ? (
          <Empty icon="drafts" title={tr('Ancora nessuna bozza', 'No drafts yet')}>
            {tr('Scrivine una con “Nuova bozza”, o chiedi al tuo assistente di preparare una risposta.', 'Write one with “New draft”, or ask your assistant to prepare a reply.')}
          </Empty>
        ) : null}
      </section>
    </div>
  );
}

function BackBar({ onBack }: { onBack: () => void }) {
  return (
    <div className="toolbar phone-only">
      <button type="button" className="quiet icon-only back" aria-label={tr('Torna all’elenco', 'Back to the list')} onClick={onBack}>
        <Icon name="back" />
      </button>
    </div>
  );
}

function Editor(props: {
  draft: Draft | undefined;
  reply: Reply | null;
  mailboxes: Mailbox[];
  onBack: () => void;
  onSaved: (draft: Draft) => void;
  /** The server has a newer version of this draft than the one shown. */
  onStale: () => void;
  onDeleted: (id: string) => void;
}) {
  const { draft } = props;
  const [saved, setSaved] = useState(draft);
  const [form, setForm] = useState<Form>(() => (draft ? formOf(draft) : blank(props.reply)));
  const [confirming, setConfirming] = useState(false);
  /** The person chose to change a draft that is waiting to be sent. */
  const [editing, setEditing] = useState(false);
  const [copies, setCopies] = useState(false);
  /** While it goes out the review stays: fields shown now could take text that is never sent. */
  const [sending, setSending] = useState(false);
  const action = useAction();
  const top = useRef<HTMLDivElement>(null);

  const mailboxId = form.mailboxId || props.mailboxes[0]?.id || '';
  const count = split(form.to).length + split(form.cc).length + split(form.bcc).length;
  const sent = saved?.status === 'sent';
  const dirty = !saved || JSON.stringify(formOf(saved)) !== JSON.stringify(form);

  // What leaving now would lose: a change to a saved draft, or text typed into a new one.
  const start = saved ? formOf(saved) : blank(props.reply);
  const edited = !sent && (['to', 'cc', 'bcc', 'subject', 'text'] as const).some((k) => form[k] !== start[k]);
  useEffect(() => {
    setUnsaved(edited);
    return () => setUnsaved(false);
  }, [edited]);

  const waiting = !!saved?.sendRequestedAt && !sent;
  /** The message is shown as it will go out, not as fields: before sending, and once sent. */
  const reviewing = sent || confirming || sending || (waiting && !editing && !edited);
  // A review is read from the top.
  useEffect(() => {
    if (reviewing) top.current?.closest('.detail-pane')?.scrollTo(0, 0);
  }, [reviewing]);

  const show = (next: Draft) => {
    setSaved(next);
    setForm(formOf(next));
    setConfirming(false);
  };

  // The draft can change behind this screen (an assistant edits it, or asks to send it). With nothing
  // typed here the new version is simply shown; otherwise the person chooses.
  const incoming = props.draft && saved && props.draft.id === saved.id && props.draft.rev >= saved.rev ? props.draft : undefined;
  const behind = !!incoming && incoming.rev > saved!.rev;
  useEffect(() => {
    if (!incoming || edited) return;
    // A token may also have sent it, or tried to.
    if (behind || incoming.sendRequestedAt !== saved!.sendRequestedAt || incoming.sendUncertain !== saved!.sendUncertain || (incoming.status === 'sent' && !sent)) show(incoming);
  }, [incoming?.rev, incoming?.sendRequestedAt, incoming?.sendUncertain, incoming?.status]);

  /** A refusal because the draft moved on: fetch it, so the person can read it again. */
  const checked = async <T,>(request: Promise<T>): Promise<T> => {
    try {
      return await request;
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'draft_changed' || err.code === 'send_unconfirmed')) props.onStale();
      throw err;
    }
  };

  const change = (patch: Partial<Form>) => {
    setForm({ ...form, ...patch });
    setConfirming(false);
  };

  /** Saves what is on screen, so that what gets sent or copied is exactly what was read. */
  const save = async (): Promise<Draft> => {
    if (saved && !dirty) return saved;
    const fields = {
      to: split(form.to),
      cc: split(form.cc),
      bcc: split(form.bcc),
      subject: form.subject,
      text: form.text,
    };
    const next = saved
      ? await checked(mail<Draft>('PATCH', `/drafts/${saved.id}`, { ...fields, rev: saved.rev }))
      : await mail<Draft>('POST', `/mailboxes/${mailboxId}/drafts`, {
          ...fields,
          saveToProvider: form.keep,
          ...(props.reply?.messageId ? { replyTo: { messageId: props.reply.messageId } } : {}),
        });
    setSaved(next);
    setForm(formOf(next));
    return next;
  };

  /** A change to the files of the draft: saved text first, so both end up on the same version. */
  const changeFiles = (change: (current: Draft) => Promise<Draft>, done: string) =>
    void action.run(async () => {
      const current = await save();
      // Shown as saved even if the change fails, so a retry doesn't make a second draft.
      props.onSaved(current);
      const next = await checked(change(current));
      show(next);
      props.onSaved(next);
      notify(done);
    });

  const attach = (file: File) =>
    changeFiles(async (current) => {
      if (file.size > MAX_UPLOAD_BYTES) throw new Error(tr('Una bozza contiene al massimo 10 MB di allegati.', 'A draft holds at most 10 MB of attachments.'));
      return mail<Draft>('POST', `/drafts/${current.id}/attachments`, {
        filename: file.name,
        ...(file.type ? { contentType: file.type } : {}),
        contentBase64: await base64(file),
        rev: current.rev,
      });
    }, tr('File allegato', 'File attached'));

  const send = () =>
    void action.run(async () => {
      setSending(true);
      // A send that fails has to be confirmed again.
      setConfirming(false);
      try {
        const next = await save();
        // Shown as saved even if sending fails, so a retry doesn't make a second draft.
        props.onSaved(next);
        // The session, not an API token: only the signed-in person can send (SPEC §5).
        await checked(session('POST', `/me/drafts/${next.id}/send`, { rev: next.rev }));
        const done: Draft = { ...next, status: 'sent', sendRequestedAt: null, sendUncertain: false };
        show(done);
        props.onSaved(done);
        notify(tr('Inviato', 'Sent'));
      } finally {
        setSending(false);
      }
    });

  const decline = () =>
    void action.run(async () => {
      const next = await mail<Draft>('DELETE', `/drafts/${saved!.id}/send-request`);
      setSaved(next);
      props.onSaved(next);
      notify(tr('Non inviata. La bozza è ancora qui.', 'Not sent. The draft is still here.'));
    });

  if (props.mailboxes.length === 0) {
    return (
      <>
        <BackBar onBack={props.onBack} />
        <Empty icon="mailboxes" title={tr('Prima collega una casella', 'Connect a mailbox first')}>
          {tr('Una bozza si scrive da uno dei tuoi indirizzi.', 'A draft is written from one of your addresses.')} <a href="#/mailboxes">{tr('Aggiungi una casella', 'Add a mailbox')}</a>
        </Empty>
      </>
    );
  }

  const address = props.mailboxes.find((m) => m.id === (saved?.mailboxId ?? mailboxId))?.address;
  const files = saved?.attachments ?? [];
  const fetchFile = (id: string, filename: string) => void action.run(() => download(`/drafts/${saved!.id}/attachments/${id}`, filename));

  const input = (name: 'to' | 'cc' | 'bcc', label: string, extra?: ReactNode) => (
    <div className="line-field">
      <label htmlFor={`draft-${name}`}>{label}</label>
      <input id={`draft-${name}`} value={form[name]} placeholder={name === 'to' ? tr('Separa gli indirizzi con una virgola', 'Separate addresses with commas') : ''} onChange={(e) => change({ [name]: e.target.value })} />
      {extra}
    </div>
  );

  return (
    <>
      <div className="toolbar" ref={top}>
        <button type="button" className="quiet icon-only back" aria-label={tr('Torna all’elenco', 'Back to the list')} onClick={props.onBack}>
          <Icon name="back" />
        </button>
        <h2 className="toolbar-title">{sent ? tr('Messaggio inviato', 'Sent message') : sending ? tr('Invio in corso', 'Sending') : confirming ? tr('Controlla prima di inviare', 'Review before sending') : waiting && reviewing ? tr('In attesa di te', 'Waiting for you') : saved ? tr('Bozza', 'Draft') : tr('Nuova bozza', 'New draft')}</h2>
        <span className="spacer" />
        {saved && !dirty && <CopyButton value={saved.rendered} label={tr('Copia come testo', 'Copy as text')} className="quiet tool" />}
        {saved && (
          <Confirm
            label={tr('Elimina', 'Delete')}
            icon="trash"
            confirm={tr('Elimina bozza', 'Delete draft')}
            disabled={action.busy}
            onConfirm={() =>
              void action.run(async () => {
                await mail('DELETE', `/drafts/${saved.id}`);
                props.onDeleted(saved.id);
                notify(tr('Bozza eliminata', 'Draft deleted'));
              })
            }
          />
        )}
      </div>
      <div className="writing-column">
        {sent && <Notice tone="good" title={tr('Inviato. Non si può più modificare.', 'Sent. It can no longer be edited.')} />}
        {waiting && (
          <Notice tone="ask" title={tr('Il tuo assistente chiede di inviare questo', 'Your assistant asks to send this')}>
            <span>{tr('Controlla i destinatari e tutto il messaggio. Non parte niente finché non lo invii tu.', 'Check the recipients and the whole message. Nothing goes out until you send it.')}</span>
            {!reviewing && (
              <div>
                <button type="button" disabled={action.busy} onClick={decline}>
                  {tr('Non inviare', 'Don’t send')}
                </button>
              </div>
            )}
          </Notice>
        )}
        {confirming && !waiting && (
          <Notice tone="warn" title={tr('Rileggilo tutto, poi invia. Non si può annullare l’invio.', 'Read it through, then send. It can’t be unsent.')}>
            <span>{tr('Questo è esattamente ciò che partirà dalla tua casella.', 'This is exactly what will leave your mailbox.')}</span>
          </Notice>
        )}
        {saved?.sendUncertain && !sent && (
          <Notice tone="bad" role="alert" title={tr('Potrebbe essere già stato inviato', 'This may already have been sent')}>
            <span>{tr('Il provider non l’ha mai confermato. Guarda nella posta inviata della casella prima di inviarlo di nuovo.', 'The provider never confirmed it. Look in the mailbox’s Sent folder before you send it again.')}</span>
          </Notice>
        )}
        {saved?.replyToDiffers && !sent && (
          <Notice tone="bad" role="alert" title={tr('Controlla l’indirizzo', 'Check the address')}>
            <span>{tr('Questa risposta va all’indirizzo indicato dall’email per le risposte, che non è quello da cui è arrivata.', 'This reply goes where the email asked for replies, which is not the address it came from.')}</span>
          </Notice>
        )}
        {behind && edited && (
          <Notice tone="bad" role="alert" title={tr('Questa bozza è cambiata da quando l’hai aperta.', 'This draft changed since you opened it.')}>
            <div>
              <button type="button" onClick={() => show(incoming!)}>
                {tr('Scarta le mie modifiche e mostra la nuova versione', 'Drop my edits and show the new version')}
              </button>
            </div>
          </Notice>
        )}

        {reviewing ? (
          <>
            {/* The one light surface in the app: what goes out, in full. No inner scrolling, so nothing hides further down. */}
            <article className="paper">
              <dl>
                <dt>{tr('Da', 'From')}</dt>
                <dd>{address}</dd>
                <dt>{tr('A', 'To')}</dt>
                <dd>{split(form.to).join(', ')}</dd>
                <dt>Cc</dt>
                <dd className={split(form.cc).length ? undefined : 'none'}>{split(form.cc).join(', ') || tr('nessuno', 'nobody')}</dd>
                <dt>{tr('Ccn', 'Bcc')}</dt>
                <dd className={split(form.bcc).length ? undefined : 'none'}>{split(form.bcc).join(', ') || tr('nessuno', 'nobody')}</dd>
                <dt>{tr('Oggetto', 'Subject')}</dt>
                <dd className="paper-subject">{form.subject || noSubject()}</dd>
                <dt>{tr('Allegati', 'Attached')}</dt>
                <dd className={files.length ? undefined : 'none'}>
                  {files.length === 0
                    ? tr('nessuno', 'nothing')
                    : files.map((a) => (
                        <span className="paper-file" key={a.id}>
                          <span>
                            {a.filename} ({a.contentType}, {size(a.size)})
                          </span>
                          {/* Once sent, only the record stays here: the file is in the mailbox with the message. */}
                          {!sent && (
                            <button type="button" className="icon-only" aria-label={tr(`Scarica ${a.filename}`, `Download ${a.filename}`)} title={tr('Scarica', 'Download')} onClick={() => fetchFile(a.id, a.filename)}>
                              <Icon name="download" size={16} />
                            </button>
                          )}
                        </span>
                      ))}
                </dd>
              </dl>
              <div className="paper-body">{form.text}</div>
            </article>
            <Alert>{action.error}</Alert>
            {!sent && (
              // "Cancel" takes the place where "Send…" was, so a double click can't send.
              <div className="decide">
                {sending ? (
                  <button type="button" className="primary" disabled>
                    <Icon name="send" />
                    {tr('Invio in corso…', 'Sending…')}
                  </button>
                ) : confirming ? (
                  <>
                    <button type="button" className="primary" disabled={action.busy} onClick={send}>
                      <Icon name="send" />
                      {tr('Sì, invia', 'Yes, send it')}
                    </button>
                    <span className="spacer" />
                    <button type="button" onClick={() => setConfirming(false)}>
                      {tr('Annulla', 'Cancel')}
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" onClick={() => setEditing(true)}>
                      <Icon name="drafts" />
                      {tr('Modifica', 'Edit')}
                    </button>
                    <button type="button" className="quiet" disabled={action.busy} onClick={decline}>
                      {tr('Non inviare', 'Don’t send')}
                    </button>
                    <span className="spacer" />
                    <button type="button" className="primary" disabled={action.busy || !split(form.to).length} onClick={() => setConfirming(true)}>
                      {tr('Invia…', 'Send…')}
                    </button>
                  </>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="compose-fields">
              <div className="line-field">
                <label htmlFor="draft-from">{tr('Da', 'From')}</label>
                {saved ? (
                  <span id="draft-from" className="fixed">
                    {address}
                  </span>
                ) : (
                  <select id="draft-from" value={mailboxId} onChange={(e) => change({ mailboxId: e.target.value })}>
                    {props.mailboxes.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.address}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              {input(
                'to',
                tr('A', 'To'),
                !(copies || form.cc || form.bcc) && (
                  <button type="button" className="quiet" onClick={() => setCopies(true)}>
                    {tr('Cc, Ccn', 'Cc, Bcc')}
                  </button>
                ),
              )}
              {(copies || form.cc || form.bcc) && (
                <>
                  {input('cc', 'Cc')}
                  {input('bcc', tr('Ccn', 'Bcc'))}
                </>
              )}
              <div className="line-field">
                <label htmlFor="draft-subject">{tr('Oggetto', 'Subject')}</label>
                <input id="draft-subject" className="subject-input" value={form.subject} onChange={(e) => change({ subject: e.target.value })} />
              </div>
              <textarea aria-label={tr('Messaggio', 'Message')} placeholder={tr('Scrivi il messaggio', 'Write your message')} value={form.text} onChange={(e) => change({ text: e.target.value })} />
              <div className="files">
                {files.map((a) => (
                  <span className="file" key={a.id}>
                    <Icon name="clip" />
                    <span className="name">{a.filename}</span>
                    <span className="muted small">{size(a.size)}</span>
                    <button type="button" className="quiet icon-only" aria-label={tr(`Scarica ${a.filename}`, `Download ${a.filename}`)} title={tr('Scarica', 'Download')} onClick={() => fetchFile(a.id, a.filename)}>
                      <Icon name="download" />
                    </button>
                    <button
                      type="button"
                      className="quiet icon-only"
                      aria-label={tr(`Rimuovi ${a.filename}`, `Remove ${a.filename}`)}
                      title={tr('Rimuovi', 'Remove')}
                      disabled={action.busy}
                      onClick={() => changeFiles((current) => mail<Draft>('DELETE', `/drafts/${current.id}/attachments/${a.id}?rev=${current.rev}`), tr('File rimosso', 'File removed'))}
                    >
                      <Icon name="close" />
                    </button>
                  </span>
                ))}
                <label className="button quiet attach">
                  <Icon name="clip" />
                  {tr('Allega un file', 'Attach a file')}
                  <input
                    type="file"
                    disabled={action.busy || (!saved && !split(form.to).length)}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) attach(file);
                    }}
                  />
                </label>
                {!saved && !split(form.to).length && <span className="muted small">{tr('Prima aggiungi un destinatario.', 'Add a recipient first.')}</span>}
              </div>
            </div>
            {!saved && (
              <label className="check">
                <input type="checkbox" checked={form.keep} onChange={(e) => change({ keep: e.target.checked })} />
                <span>{tr('Tieni una copia anche nelle bozze della casella', 'Also keep a copy in the mailbox’s Drafts folder')}</span>
              </label>
            )}
            {count >= MAX_RECIPIENTS - 10 && (
              <p className="muted small">
                {tr(`${count} destinatari su ${MAX_RECIPIENTS}`, `${count} of ${MAX_RECIPIENTS} recipients`)}
              </p>
            )}
            <Alert>{action.error}</Alert>
            <div className="decide sticky">
              <button type="button" disabled={action.busy || !dirty} onClick={() => void action.run(async () => (props.onSaved(await save()), notify(tr('Bozza salvata', 'Draft saved'))))}>
                {tr('Salva bozza', 'Save draft')}
              </button>
              <span className="muted small">{saved && !dirty ? tr('Salvata', 'Saved') : edited ? tr('Non ancora salvata', 'Not saved yet') : ''}</span>
              <span className="spacer" />
              <button type="button" className="primary" disabled={action.busy || !split(form.to).length} onClick={() => setConfirming(true)}>
                {tr('Controlla e invia', 'Review and send')}
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
}
