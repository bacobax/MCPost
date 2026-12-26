import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, download, mail, session } from '../api.js';
import { Icon } from '../icons.js';
import type { Draft, Mailbox, Reply } from '../types.js';
import { Alert, Confirm, CopyButton, Empty, Notice, Skeleton, mayLeave, notify, setUnsaved, size, useAction, useLoad, when } from '../ui.js';

const MAX_RECIPIENTS = 50;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const base64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('The file could not be read.'));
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
const GROUPS = ['Waiting for you', 'Drafts', 'Sent'] as const;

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
      <section className="list-pane" aria-label="Drafts">
        <header className="list-head">
          <div className="title">
            <h1>Drafts</h1>
            <button type="button" className="quiet phone-compose" onClick={start}>
              <Icon name="plus" />
              New draft
            </button>
          </div>
          <p className="muted small">When an assistant asks to send one, it waits here for you.</p>
        </header>
        <div className="list">
          <Alert>{list.error}</Alert>
          {!list.data && !list.error && <Skeleton label="Loading your drafts" />}
          {isNew && (
            <button type="button" className="row-item" aria-current onClick={() => setReading(true)}>
              <span className="who">
                <span className="name">New draft</span>
              </span>
              <span className="preview">Not saved yet</span>
            </button>
          )}
          {GROUPS.map((title, group) => {
            const items = drafts.filter((d) => rank(d) === group);
            return items.length === 0 ? null : (
              <section key={title}>
                <h2 className={group === 0 ? 'group-head ask' : 'group-head'}>{title}</h2>
                {items.map((d) => (
                  <button type="button" key={d.id} className={group === 0 ? 'row-item waiting' : 'row-item'} aria-current={d.id === draft?.id} onClick={() => open(d)}>
                    <span className="who">
                      <span className="name">{d.to.join(', ') || 'No recipient yet'}</span>
                    </span>
                    <span className="time">{when(d.updatedAt)}</span>
                    <span className="subject">{d.subject || '(no subject)'}</span>
                    <span className="preview">{d.text}</span>
                    {d.savedToProvider && group === 1 && <span className="tag">Also in the mailbox’s Drafts</span>}
                  </button>
                ))}
              </section>
            );
          })}
        </div>
      </section>
      <section className="detail-pane" aria-label="Draft">
        {list.data && missing ? (
          <>
            <BackBar onBack={() => setReading(false)} />
            <Empty icon="alert" title="This draft isn’t here" role="alert">
              The draft in this link isn’t here: it was deleted, or it belongs to another account.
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
          <Empty icon="drafts" title="No drafts yet">
            Write one with “New draft”, or ask your assistant to prepare a reply.
          </Empty>
        ) : null}
      </section>
    </div>
  );
}

function BackBar({ onBack }: { onBack: () => void }) {
  return (
    <div className="toolbar phone-only">
      <button type="button" className="quiet icon-only back" aria-label="Back to the list" onClick={onBack}>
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
      if (file.size > MAX_UPLOAD_BYTES) throw new Error('A draft holds at most 10 MB of attachments.');
      return mail<Draft>('POST', `/drafts/${current.id}/attachments`, {
        filename: file.name,
        ...(file.type ? { contentType: file.type } : {}),
        contentBase64: await base64(file),
        rev: current.rev,
      });
    }, 'File attached');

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
        notify('Sent');
      } finally {
        setSending(false);
      }
    });

  const decline = () =>
    void action.run(async () => {
      const next = await mail<Draft>('DELETE', `/drafts/${saved!.id}/send-request`);
      setSaved(next);
      props.onSaved(next);
      notify('Not sent. The draft is still here.');
    });

  if (props.mailboxes.length === 0) {
    return (
      <>
        <BackBar onBack={props.onBack} />
        <Empty icon="mailboxes" title="Connect a mailbox first">
          A draft is written from one of your addresses. <a href="#/mailboxes">Add a mailbox</a>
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
      <input id={`draft-${name}`} value={form[name]} placeholder={name === 'to' ? 'Separate addresses with commas' : ''} onChange={(e) => change({ [name]: e.target.value })} />
      {extra}
    </div>
  );

  return (
    <>
      <div className="toolbar" ref={top}>
        <button type="button" className="quiet icon-only back" aria-label="Back to the list" onClick={props.onBack}>
          <Icon name="back" />
        </button>
        <h2 className="toolbar-title">{sent ? 'Sent message' : sending ? 'Sending' : confirming ? 'Review before sending' : waiting && reviewing ? 'Waiting for you' : saved ? 'Draft' : 'New draft'}</h2>
        <span className="spacer" />
        {saved && !dirty && <CopyButton value={saved.rendered} label="Copy as text" className="quiet tool" />}
        {saved && (
          <Confirm
            label="Delete"
            icon="trash"
            confirm="Delete draft"
            disabled={action.busy}
            onConfirm={() =>
              void action.run(async () => {
                await mail('DELETE', `/drafts/${saved.id}`);
                props.onDeleted(saved.id);
                notify('Draft deleted');
              })
            }
          />
        )}
      </div>
      <div className="writing-column">
        {sent && <Notice tone="good" title="Sent. It can no longer be edited." />}
        {waiting && (
          <Notice tone="ask" title="Your assistant asks to send this">
            <span>Check the recipients and the whole message. Nothing goes out until you send it.</span>
            {!reviewing && (
              <div>
                <button type="button" disabled={action.busy} onClick={decline}>
                  Don’t send
                </button>
              </div>
            )}
          </Notice>
        )}
        {confirming && !waiting && (
          <Notice tone="warn" title="Read it through, then send. It can’t be unsent.">
            <span>This is exactly what will leave your mailbox.</span>
          </Notice>
        )}
        {saved?.sendUncertain && !sent && (
          <Notice tone="bad" role="alert" title="This may already have been sent">
            <span>The provider never confirmed it. Look in the mailbox’s Sent folder before you send it again.</span>
          </Notice>
        )}
        {saved?.replyToDiffers && !sent && (
          <Notice tone="bad" role="alert" title="Check the address">
            <span>This reply goes where the email asked for replies, which is not the address it came from.</span>
          </Notice>
        )}
        {behind && edited && (
          <Notice tone="bad" role="alert" title="This draft changed since you opened it.">
            <div>
              <button type="button" onClick={() => show(incoming!)}>
                Drop my edits and show the new version
              </button>
            </div>
          </Notice>
        )}

        {reviewing ? (
          <>
            {/* The one light surface in the app: what goes out, in full. No inner scrolling, so nothing hides further down. */}
            <article className="paper">
              <dl>
                <dt>From</dt>
                <dd>{address}</dd>
                <dt>To</dt>
                <dd>{split(form.to).join(', ')}</dd>
                <dt>Cc</dt>
                <dd className={split(form.cc).length ? undefined : 'none'}>{split(form.cc).join(', ') || 'nobody'}</dd>
                <dt>Bcc</dt>
                <dd className={split(form.bcc).length ? undefined : 'none'}>{split(form.bcc).join(', ') || 'nobody'}</dd>
                <dt>Subject</dt>
                <dd className="paper-subject">{form.subject || '(no subject)'}</dd>
                <dt>Attached</dt>
                <dd className={files.length ? undefined : 'none'}>
                  {files.length === 0
                    ? 'nothing'
                    : files.map((a) => (
                        <span className="paper-file" key={a.id}>
                          <span>
                            {a.filename} ({a.contentType}, {size(a.size)})
                          </span>
                          {/* Once sent, only the record stays here: the file is in the mailbox with the message. */}
                          {!sent && (
                            <button type="button" className="icon-only" aria-label={`Download ${a.filename}`} title="Download" onClick={() => fetchFile(a.id, a.filename)}>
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
                    Sending…
                  </button>
                ) : confirming ? (
                  <>
                    <button type="button" className="primary" disabled={action.busy} onClick={send}>
                      <Icon name="send" />
                      Yes, send it
                    </button>
                    <span className="spacer" />
                    <button type="button" onClick={() => setConfirming(false)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" onClick={() => setEditing(true)}>
                      <Icon name="drafts" />
                      Edit
                    </button>
                    <button type="button" className="quiet" disabled={action.busy} onClick={decline}>
                      Don’t send
                    </button>
                    <span className="spacer" />
                    <button type="button" className="primary" disabled={action.busy || !split(form.to).length} onClick={() => setConfirming(true)}>
                      Send…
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
                <label htmlFor="draft-from">From</label>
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
                'To',
                !(copies || form.cc || form.bcc) && (
                  <button type="button" className="quiet" onClick={() => setCopies(true)}>
                    Cc, Bcc
                  </button>
                ),
              )}
              {(copies || form.cc || form.bcc) && (
                <>
                  {input('cc', 'Cc')}
                  {input('bcc', 'Bcc')}
                </>
              )}
              <div className="line-field">
                <label htmlFor="draft-subject">Subject</label>
                <input id="draft-subject" className="subject-input" value={form.subject} onChange={(e) => change({ subject: e.target.value })} />
              </div>
              <textarea aria-label="Message" placeholder="Write your message" value={form.text} onChange={(e) => change({ text: e.target.value })} />
              <div className="files">
                {files.map((a) => (
                  <span className="file" key={a.id}>
                    <Icon name="clip" />
                    <span className="name">{a.filename}</span>
                    <span className="muted small">{size(a.size)}</span>
                    <button type="button" className="quiet icon-only" aria-label={`Download ${a.filename}`} title="Download" onClick={() => fetchFile(a.id, a.filename)}>
                      <Icon name="download" />
                    </button>
                    <button
                      type="button"
                      className="quiet icon-only"
                      aria-label={`Remove ${a.filename}`}
                      title="Remove"
                      disabled={action.busy}
                      onClick={() => changeFiles((current) => mail<Draft>('DELETE', `/drafts/${current.id}/attachments/${a.id}?rev=${current.rev}`), 'File removed')}
                    >
                      <Icon name="close" />
                    </button>
                  </span>
                ))}
                <label className="button quiet attach">
                  <Icon name="clip" />
                  Attach a file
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
                {!saved && !split(form.to).length && <span className="muted small">Add a recipient first.</span>}
              </div>
            </div>
            {!saved && (
              <label className="check">
                <input type="checkbox" checked={form.keep} onChange={(e) => change({ keep: e.target.checked })} />
                <span>Also keep a copy in the mailbox’s Drafts folder</span>
              </label>
            )}
            {count >= MAX_RECIPIENTS - 10 && (
              <p className="muted small">
                {count} of {MAX_RECIPIENTS} recipients
              </p>
            )}
            <Alert>{action.error}</Alert>
            <div className="decide sticky">
              <button type="button" disabled={action.busy || !dirty} onClick={() => void action.run(async () => (props.onSaved(await save()), notify('Draft saved')))}>
                Save draft
              </button>
              <span className="muted small">{saved && !dirty ? 'Saved' : edited ? 'Not saved yet' : ''}</span>
              <span className="spacer" />
              <button type="button" className="primary" disabled={action.busy || !split(form.to).length} onClick={() => setConfirming(true)}>
                Review and send
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
}
