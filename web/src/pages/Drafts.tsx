import { useEffect, useState } from 'react';
import { ApiError, download, mail, session } from '../api.js';
import type { Draft, Mailbox, Reply } from '../types.js';
import { Alert, Confirm, Field, Page, mayLeave, notify, setUnsaved, useAction, useLoad, when } from '../ui.js';

const MAX_RECIPIENTS = 50;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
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

export function Drafts({
  reply,
  startNew,
  openId,
  onReplyUsed,
}: {
  reply: Reply | null;
  startNew: boolean;
  /** The draft a link asks for. */
  openId: string | undefined;
  onReplyUsed: () => void;
}) {
  /** A draft id, or 'new'. */
  const [selected, setSelected] = useState<string | undefined>(reply || startNew ? 'new' : openId);
  const [replying, setReplying] = useState(reply);
  /** Bumped only when the person moves to another draft, so saving and sending keep the same editor. */
  const [editor, setEditor] = useState(0);
  /** What the last save returned, and what was deleted: shown before the list has reloaded. */
  const [latest, setLatest] = useState<Draft>();
  const [deleted, setDeleted] = useState<string[]>([]);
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
  // The ones waiting to be sent come first.
  const drafts = merged.filter((d) => !deleted.includes(d.id)).sort((a, b) => Number(!!b.sendRequestedAt) - Number(!!a.sendRequestedAt));
  // A linked draft that isn't there is said so: showing another one in its place could get that one sent.
  const missing = !!openId && selected === openId && !drafts.some((d) => d.id === openId);
  const draft = selected === 'new' || missing ? undefined : (drafts.find((d) => d.id === selected) ?? drafts[0]);
  const isNew = selected === 'new';
  useEffect(() => {
    if (selected === undefined && draft) setSelected(draft.id);
  }, [selected, draft?.id]);

  return (
    <Page
      title="Drafts"
      subtitle="Nothing is sent until you press Send, even when an assistant asks"
      actions={
        <button type="button" onClick={() => mayLeave() && (setReplying(null), setSelected('new'), setEditor((n) => n + 1))}>
          New draft
        </button>
      }
    >
      <Alert>{list.error}</Alert>
      {list.data && !isNew && !missing && drafts.length === 0 && <p className="empty muted">No drafts yet.</p>}
      {list.data && missing && (
        <p className="empty muted" role="alert">
          The draft in this link isn’t here: it was deleted, or it belongs to another account.
        </p>
      )}
      {list.data && (isNew || draft || (missing && drafts.length > 0)) && (
        <div className="split">
          <div className="list">
            {isNew && (
              <button type="button" aria-current>
                <span className="subject">New draft</span>
                <span className="muted small">Not saved yet</span>
              </button>
            )}
            {drafts.map((d) => (
              <button type="button" key={d.id} aria-current={d.id === draft?.id} onClick={() => d.id !== draft?.id && mayLeave() && (setSelected(d.id), setEditor((n) => n + 1))}>
                <span className="line">
                  <span className="who">To {d.to.join(', ')}</span>
                  <span className="muted small">{when(d.updatedAt)}</span>
                </span>
                <span className="subject">{d.subject || '(no subject)'}</span>
                {d.sendRequestedAt ? (
                  <span className="pill warn">Waiting for you to send</span>
                ) : (
                  <span className="muted small">
                    {d.status === 'sent' ? 'Sent' : d.savedToProvider ? 'Copy in mailbox Drafts' : 'Only in MCPost'}
                  </span>
                )}
              </button>
            ))}
          </div>
          {!missing && <Editor
            key={editor}
            draft={draft}
            reply={isNew ? replying : null}
            mailboxes={list.data.mailboxes}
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
              list.reload();
            }}
          />}
        </div>
      )}
    </Page>
  );
}

function Editor(props: {
  draft: Draft | undefined;
  reply: Reply | null;
  mailboxes: Mailbox[];
  onSaved: (draft: Draft) => void;
  /** The server has a newer version of this draft than the one shown. */
  onStale: () => void;
  onDeleted: (id: string) => void;
}) {
  const { draft } = props;
  const [saved, setSaved] = useState(draft);
  const [form, setForm] = useState<Form>(() => (draft ? formOf(draft) : blank(props.reply)));
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState(false);
  const action = useAction();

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
    if (behind || incoming.sendRequestedAt !== saved!.sendRequestedAt) show(incoming);
  }, [incoming?.rev, incoming?.sendRequestedAt]);

  /** A refusal because the draft moved on: fetch it, so the person can read it again. */
  const checked = async <T,>(request: Promise<T>): Promise<T> => {
    try {
      return await request;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'draft_changed') props.onStale();
      throw err;
    }
  };

  const change = (patch: Partial<Form>) => {
    setForm({ ...form, ...patch });
    setConfirming(false);
    setCopied(false);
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

  if (props.mailboxes.length === 0) {
    return (
      <div className="detail">
        <p>
          Connect a mailbox first: <a href="#/mailboxes">Mailboxes</a>.
        </p>
      </div>
    );
  }

  const input = (name: 'to' | 'cc' | 'bcc' | 'subject', label: string) => (
    <Field label={label}>
      <input value={form[name]} disabled={sent} onChange={(e) => change({ [name]: e.target.value })} />
    </Field>
  );

  return (
    <div className="detail">
      {saved ? (
        <span className="muted small">From {props.mailboxes.find((m) => m.id === saved.mailboxId)?.address}</span>
      ) : (
        <>
          <Field label="From mailbox">
            <select value={mailboxId} onChange={(e) => change({ mailboxId: e.target.value })}>
              {props.mailboxes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.address}
                </option>
              ))}
            </select>
          </Field>
          <label className="check">
            <input type="checkbox" checked={form.keep} onChange={(e) => change({ keep: e.target.checked })} />
            <span>Also keep a copy in the mailbox’s Drafts folder</span>
          </label>
        </>
      )}
      {sent && (
        <div className="notice" role="status">
          Sent. It can no longer be edited.
        </div>
      )}
      {saved?.sendRequestedAt && !sent && (
        <div className="notice warn" role="status">
          <strong>Your assistant asks to send this.</strong>
          <span>Check the recipients and the whole message. Nothing goes out until you send it.</span>
          <div>
            <button
              type="button"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  const next = await mail<Draft>('DELETE', `/drafts/${saved.id}/send-request`);
                  setSaved(next);
                  props.onSaved(next);
                  notify('Not sent. The draft is still here.');
                })
              }
            >
              Don’t send
            </button>
          </div>
        </div>
      )}
      {saved?.replyToDiffers && !sent && (
        <div className="notice warn" role="alert">
          <strong>Check the address.</strong>
          <span>This reply goes where the email asked for replies, which is not the address it came from.</span>
        </div>
      )}
      {behind && edited && (
        <div className="notice warn" role="alert">
          <strong>This draft changed since you opened it.</strong>
          <div>
            <button type="button" onClick={() => show(incoming!)}>
              Drop my edits and show the new version
            </button>
          </div>
        </div>
      )}
      {input('to', 'To (separate addresses with commas)')}
      {input('cc', 'Cc')}
      {input('bcc', 'Bcc')}
      <span className="muted small">
        {count} of {MAX_RECIPIENTS} recipients
      </span>
      {input('subject', 'Subject')}
      <Field label="Message">
        <textarea rows={10} value={form.text} disabled={sent} onChange={(e) => change({ text: e.target.value })} />
      </Field>
      <div className="files">
        {saved?.attachments.map((a) => (
          <div className="row" key={a.id}>
            <span className="pill">
              {a.filename} · {size(a.size)}
            </span>
            {/* Once sent, only the record stays here: the file is in the mailbox with the message. */}
            {!sent && (
              <>
                <button type="button" onClick={() => void action.run(() => download(`/drafts/${saved.id}/attachments/${a.id}`, a.filename))}>
                  Download
                </button>
                <button
                  type="button"
                  disabled={action.busy}
                  onClick={() => changeFiles((current) => mail<Draft>('DELETE', `/drafts/${current.id}/attachments/${a.id}?rev=${current.rev}`), 'File removed')}
                >
                  Remove
                </button>
              </>
            )}
          </div>
        ))}
        {!sent && (
          <Field label="Attach a file">
            <input
              type="file"
              disabled={action.busy || (!saved && !split(form.to).length)}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) attach(file);
              }}
            />
          </Field>
        )}
      </div>
      <Alert>{action.error}</Alert>
      {confirming && (
        <div className="notice warn" role="alert">
          <strong>Send this? It can’t be unsent.</strong>
          <span>From: {props.mailboxes.find((m) => m.id === (saved?.mailboxId ?? mailboxId))?.address}</span>
          <span>To: {split(form.to).join(', ')}</span>
          <span>Cc: {split(form.cc).join(', ') || 'nobody'}</span>
          <span>Bcc: {split(form.bcc).join(', ') || 'nobody'}</span>
          <span>Subject: {form.subject || '(no subject)'}</span>
          <span>
            Attachments:{' '}
            {saved?.attachments.length ? saved.attachments.map((a) => `${a.filename} (${a.contentType}, ${size(a.size)})`).join(', ') : 'none'}
          </span>
          {/* The whole text, not a scrolling box: nothing can hide further down. */}
          <div className="body review">{form.text}</div>
          <div className="row">
            <button
              type="button"
              className="primary"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  setConfirming(false);
                  const next = await save();
                  // Shown as saved even if sending fails, so a retry doesn't make a second draft.
                  props.onSaved(next);
                  // The session, not an API token: only the signed-in person can send (SPEC §5).
                  await checked(session('POST', `/me/drafts/${next.id}/send`, { rev: next.rev }));
                  const done: Draft = { ...next, status: 'sent', sendRequestedAt: null };
                  setSaved(done);
                  props.onSaved(done);
                  notify('Sent');
                })
              }
            >
              Yes, send it
            </button>
            <button type="button" onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {!sent && !confirming && (
        <div className="line">
          <div className="row">
            <button
              type="button"
              disabled={action.busy || !dirty}
              onClick={() => void action.run(async () => (props.onSaved(await save()), notify('Draft saved')))}
            >
              Save
            </button>
            {saved && !dirty && (
              <button type="button" onClick={() => void navigator.clipboard.writeText(saved.rendered).then(() => setCopied(true))}>
                {copied ? 'Copied' : 'Copy as text'}
              </button>
            )}
            {saved && (
              <Confirm
                label="Delete"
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
          <button type="button" className="primary" disabled={action.busy || !split(form.to).length} onClick={() => setConfirming(true)}>
            Send…
          </button>
        </div>
      )}
      {sent && saved && (
        <div>
          <Confirm
            label="Delete"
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
        </div>
      )}
    </div>
  );
}
