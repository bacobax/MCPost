import { useState } from 'react';
import { mail } from '../api.js';
import type { Mailbox, Reply, Thread, ThreadSummary } from '../types.js';
import { Alert, Confirm, Page, displayName, emailOf, useAction, useLoad, when } from '../ui.js';

const FILTERS = { all: '', unread: '?unreadOnly=true', paused: '?status=paused' } as const;

export function Threads({ onReply }: { onReply: (reply: Reply) => void }) {
  const [filter, setFilter] = useState<keyof typeof FILTERS>('all');
  const [selected, setSelected] = useState<string>();
  const list = useLoad(async () => (await mail<{ items: ThreadSummary[] }>('GET', `/threads${FILTERS[filter]}`)).items, filter);
  const items = list.data ?? [];
  const current = items.find((t) => t.id === selected) ?? items[0];

  return (
    <Page
      title="Tracked"
      subtitle="New replies are added by themselves"
      actions={
        <>
          {(Object.keys(FILTERS) as (keyof typeof FILTERS)[]).map((f) => (
            <button type="button" key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {f[0]!.toUpperCase() + f.slice(1)}
            </button>
          ))}
          <button type="button" onClick={list.reload}>
            Refresh
          </button>
        </>
      }
    >
      <Alert>{list.error}</Alert>
      {list.data && items.length === 0 && (
        <p className="empty muted">Nothing here. Track a conversation from a message in the inbox.</p>
      )}
      {current && (
        <div className="split">
          <div className="list">
            {items.map((t) => (
              <button
                type="button"
                key={t.id}
                aria-current={t.id === current.id}
                className={t.unread ? 'unread' : undefined}
                onClick={() => setSelected(t.id)}
              >
                <span className="line">
                  <span className="who">{t.participants.map(displayName).join(', ')}</span>
                  <span className="muted small">{when(t.lastActivityAt)}</span>
                </span>
                <span className="subject">{t.subject || '(no subject)'}</span>
                <span className="muted small">
                  {t.unread ? 'Unread · ' : ''}
                  {t.status} · {t.messageCount} {t.messageCount === 1 ? 'message' : 'messages'}
                </span>
              </button>
            ))}
          </div>
          <Conversation key={current.id} summary={current} onChange={list.reload} onReply={onReply} />
        </div>
      )}
    </Page>
  );
}

function Conversation(props: { summary: ThreadSummary; onChange: () => void; onReply: (reply: Reply) => void }) {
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
  /** The newest sender who isn't this mailbox; if every message is ours, who the last one was written to. */
  const from = messages.map((m) => m.from[0] ?? '').findLast((a) => a && emailOf(a).toLowerCase() !== own);
  const replyTo = emailOf(from ?? last?.to[0] ?? '');

  return (
    <article className="detail">
      <h2>{summary.subject || '(no subject)'}</h2>
      <div className="row">
        {summary.unread && (
          <button type="button" disabled={action.busy} onClick={() => change(() => mail('PATCH', `/threads/${summary.id}`, { unread: false }))}>
            Mark read
          </button>
        )}
        <button
          type="button"
          disabled={action.busy}
          onClick={() =>
            change(() => mail('PATCH', `/threads/${summary.id}`, { status: summary.status === 'active' ? 'paused' : 'active' }))
          }
        >
          {summary.status === 'active' ? 'Pause' : 'Resume'}
        </button>
        <Confirm
          label="Untrack"
          confirm="Delete the stored copy"
          disabled={action.busy}
          onConfirm={() => change(() => mail('DELETE', `/threads/${summary.id}`))}
        />
      </div>
      <Alert>{action.error ?? thread.error}</Alert>
      {thread.data?.messages.map((m, i) => (
        <div className="card" key={m.messageId ?? i}>
          <span className="line">
            <strong>{displayName(m.from[0] ?? 'Unknown')}</strong>
            <span className="muted small">{when(m.date)}</span>
          </span>
          <p className="body">{m.text}</p>
        </div>
      ))}
      {last && own && (
        <div>
          <button
            type="button"
            onClick={() =>
              props.onReply({
                mailboxId: summary.mailboxId,
                to: replyTo,
                subject: /^re:/i.test(last.subject) ? last.subject : `Re: ${last.subject}`,
                messageId: last.messageId,
              })
            }
          >
            Reply as draft
          </button>
        </div>
      )}
    </article>
  );
}
