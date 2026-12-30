import { useState, type FormEvent, type ReactNode } from 'react';
import { admin } from '../api.js';
import { Mark } from '../icons.js';
import { Alert, Confirm, Field, Secret, Segmented, Skeleton, notify, useAction, useLoad, when } from '../ui.js';
import type { SendTo } from '../types.js';
import { SendTag } from './Sending.js';

type InviteStatus = 'open' | 'used' | 'expired' | 'revoked';
interface Invite {
  id: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: string | null;
  revokedAt: string | null;
  status: InviteStatus;
}
interface User {
  id: string;
  username: string;
  disabled: boolean;
  createdAt: string;
}
interface UserDetail extends User {
  mailboxes: { id: string; provider: string; address: string; label: string | null; createdAt: string; watching: boolean }[];
  apiTokens: {
    id: string;
    name: string;
    scopes: string[];
    sendTo: SendTo;
    prefix: string;
    appHost: string | null;
    createdAt: string;
    lastUsedAt: string | null;
    expiresAt: string | null;
    revokedAt: string | null;
  }[];
  counts: { drafts: number; threads: number };
}

const INVITE_STATUSES: InviteStatus[] = ['open', 'used', 'expired', 'revoked'];
const USER_STATUSES = ['enabled', 'disabled'] as const;
const statusOf = (u: User) => (u.disabled ? 'disabled' : 'enabled');
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const date = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');

/** The admin token lives in this component's state only: leaving the screen or reloading forgets it. */
export function Admin() {
  const [typed, setTyped] = useState('');
  const [key, setKey] = useState<string>();
  const login = useAction();

  if (!key) {
    const submit = (event: FormEvent) => {
      event.preventDefault();
      void login.run(async () => {
        await admin(typed, 'GET', '/admin/invites');
        setKey(typed);
        setTyped('');
      });
    };
    return (
      <div className="centered">
        <main className="narrow">
          <div className="hero">
            <Mark size={40} />
            <h1>Server admin</h1>
          </div>
          <form className="panel" onSubmit={submit}>
            <Field label="Admin token" hint="The ADMIN_TOKEN set on the server. Kept only while this screen is open.">
              <input type="password" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" required />
            </Field>
            <Alert>{login.error}</Alert>
            <button type="submit" className="primary" disabled={login.busy}>
              Continue
            </button>
          </form>
          <a className="muted center" href="#/">
            Back to the app
          </a>
        </main>
      </div>
    );
  }
  return <Console adminKey={key} />;
}

function Console({ adminKey }: { adminKey: string }) {
  const invites = useLoad(async () => (await admin<{ items: Invite[] }>(adminKey, 'GET', '/admin/invites')).items, 'invites');
  const users = useLoad(async () => (await admin<{ items: User[] }>(adminKey, 'GET', '/admin/users')).items, 'users');
  const [tab, setTab] = useState<'users' | 'invites'>('users');

  return (
    <div className="console">
      <header className="page-head">
        <div>
          <h1>Server admin</h1>
          <p className="muted">Accounts and invites. This key can’t read anyone’s mail.</p>
        </div>
        <div className="row">
          <button type="button" onClick={() => (invites.reload(), users.reload())}>
            Refresh
          </button>
          <a className="button" href="#/">
            Leave admin
          </a>
        </div>
      </header>
      <div className="stack">
        <Segmented
          label="Section"
          value={tab}
          onChange={setTab}
          options={(['users', 'invites'] as const).map(
            (t) =>
              [
                t,
                <>
                  {cap(t)} <span className="count">{(t === 'users' ? users.data : invites.data)?.length ?? '…'}</span>
                </>,
              ] as const,
          )}
        />
        <Alert>{invites.error ?? users.error}</Alert>
        {tab === 'users' ? (
          <Users adminKey={adminKey} users={users.data} onChange={users.reload} />
        ) : (
          <Invites adminKey={adminKey} invites={invites.data} users={users.data ?? []} onChange={invites.reload} />
        )}
      </div>
    </div>
  );
}

/** Status filter chips with counts, an optional grouping by status, and the items themselves. */
function Grouped<T, S extends string>(props: {
  items: T[] | undefined;
  statuses: readonly S[];
  statusOf: (item: T) => S;
  matches?: (item: T, search: string) => boolean;
  empty: string;
  children: (items: T[]) => ReactNode;
}) {
  const [filter, setFilter] = useState<S | 'all'>('all');
  const [grouped, setGrouped] = useState(false);
  const [search, setSearch] = useState('');
  if (!props.items) return <Skeleton rows={4} label="Loading" />;

  const searched = props.matches && search ? props.items.filter((i) => props.matches!(i, search.toLowerCase())) : props.items;
  const shown = filter === 'all' ? searched : searched.filter((i) => props.statusOf(i) === filter);

  return (
    <>
      <div className="line">
        <div className="chips" role="group" aria-label="Filter by status">
          {(['all', ...props.statuses] as (S | 'all')[]).map((s) => (
            <button type="button" key={s} aria-pressed={filter === s} onClick={() => setFilter(s)}>
              {cap(s)}{' '}
              <span className="count">{s === 'all' ? searched.length : searched.filter((i) => props.statusOf(i) === s).length}</span>
            </button>
          ))}
        </div>
        <div className="row">
          {props.matches && (
            <input type="search" placeholder="Search by name" aria-label="Search by name" value={search} onChange={(e) => setSearch(e.target.value)} />
          )}
          <label className="check">
            <input type="checkbox" checked={grouped} onChange={(e) => setGrouped(e.target.checked)} />
            <span>Group by status</span>
          </label>
        </div>
      </div>
      {shown.length === 0 && <p className="muted">{props.empty}</p>}
      {!grouped && shown.length > 0 && props.children(shown)}
      {grouped &&
        props.statuses.map((status) => {
          const group = shown.filter((i) => props.statusOf(i) === status);
          return group.length === 0 ? null : (
            <section className="group" key={status}>
              <h3>
                {cap(status)} <span className="count">{group.length}</span>
              </h3>
              {props.children(group)}
            </section>
          );
        })}
    </>
  );
}

const PILL: Record<string, string> = { open: 'pill good', enabled: 'pill good', revoked: 'pill bad', disabled: 'pill bad', expired: 'pill warn', used: 'pill' };

function Invites(props: { adminKey: string; invites: Invite[] | undefined; users: User[]; onChange: () => void }) {
  const [code, setCode] = useState<string>();
  const action = useAction();
  const run = (request: () => Promise<unknown>, done: string) =>
    void action.run(async () => {
      await request();
      notify(done);
      props.onChange();
    });
  const nameOf = (id: string) => props.users.find((u) => u.id === id)?.username ?? 'a deleted user';

  return (
    <section className="section">
      <div className="line">
        <h2>Invites</h2>
        <button
          type="button"
          className="primary"
          disabled={action.busy}
          onClick={() => run(async () => setCode((await admin<{ code: string }>(props.adminKey, 'POST', '/admin/invites')).code), 'Invite created')}
        >
          Create invite
        </button>
      </div>
      {code && <Secret key={code} title="New invite code. Shown only once." value={code} />}
      <Alert>{action.error}</Alert>
      <Grouped items={props.invites} statuses={INVITE_STATUSES} statusOf={(i) => i.status} empty="No invites here.">
        {(items) => (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Created</th>
                  <th scope="col">Details</th>
                  <th scope="col">Status</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id}>
                    <th scope="row">{date(i.createdAt)}</th>
                    <td>
                      {i.status === 'used' && `Used by ${nameOf(i.usedBy ?? '')}, ${date(i.usedAt)}`}
                      {i.status === 'open' && `Expires ${date(i.expiresAt)}`}
                      {i.status === 'expired' && `Expired ${date(i.expiresAt)}`}
                      {i.status === 'revoked' && `Revoked ${date(i.revokedAt)}`}
                    </td>
                    <td>
                      <span className={PILL[i.status]}>{cap(i.status)}</span>
                    </td>
                    <td>
                      <div className="row">
                        {i.status === 'open' && (
                          <button
                            type="button"
                            disabled={action.busy}
                            onClick={() => run(() => admin(props.adminKey, 'DELETE', `/admin/invites/${i.id}`), 'Invite revoked')}
                          >
                            Revoke
                          </button>
                        )}
                        <Confirm
                          label="Delete"
                          confirm="Delete for good"
                          disabled={action.busy}
                          onConfirm={() => run(() => admin(props.adminKey, 'DELETE', `/admin/invites/${i.id}?permanent=true`), 'Invite deleted')}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Grouped>
    </section>
  );
}

function Users(props: { adminKey: string; users: User[] | undefined; onChange: () => void }) {
  const [open, setOpen] = useState<string>();

  return (
    <section className="section">
      <h2>Users</h2>
      <Grouped
        items={props.users}
        statuses={USER_STATUSES}
        statusOf={statusOf}
        matches={(u, search) => u.username.includes(search)}
        empty="No users here."
      >
        {(items) => (
          <ul className="people">
            {items.map((u) => (
              <li key={u.id}>
                <button type="button" className="person" aria-expanded={open === u.id} onClick={() => setOpen(open === u.id ? undefined : u.id)}>
                  <span className="avatar" aria-hidden="true">
                    {u.username.charAt(0).toUpperCase()}
                  </span>
                  <span className="who">{u.username}</span>
                  <span className="muted small">Joined {when(u.createdAt)}</span>
                  <span className={PILL[statusOf(u)]}>{cap(statusOf(u))}</span>
                </button>
                {open === u.id && <Person adminKey={props.adminKey} id={u.id} onChange={props.onChange} />}
              </li>
            ))}
          </ul>
        )}
      </Grouped>
    </section>
  );
}

/** Loaded only when a row is opened: the admin routes are rate-limited. */
function Person(props: { adminKey: string; id: string; onChange: () => void }) {
  const detail = useLoad(() => admin<UserDetail>(props.adminKey, 'GET', `/admin/users/${props.id}`), props.id);
  const action = useAction();
  const [deleting, setDeleting] = useState(false);
  const [typed, setTyped] = useState('');
  const [old, setOld] = useState(false);
  const user = detail.data;
  if (!user) return detail.error ? <Alert>{detail.error}</Alert> : <Skeleton rows={3} label="Loading the account" />;

  const live = (t: UserDetail['apiTokens'][number]) => !t.revokedAt && (!t.expiresAt || new Date(t.expiresAt) > new Date());
  const tokens = user.apiTokens.filter((t) => old || live(t));
  const inactive = user.apiTokens.filter((t) => !live(t)).length;

  const setDisabled = (disabled: boolean) =>
    void action.run(async () => {
      await admin(props.adminKey, 'PATCH', `/admin/users/${user.id}`, { disabled });
      notify(disabled ? `${user.username} disabled` : `${user.username} enabled`);
      props.onChange();
      detail.reload();
    });

  const remove = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      await admin(props.adminKey, 'DELETE', `/admin/users/${user.id}`);
      notify(`${user.username} deleted`);
      props.onChange();
    });
  };

  return (
    <div className="person-detail">
      <dl>
        <div>
          <dt>Joined</dt>
          <dd>{date(user.createdAt)}</dd>
        </div>
        <div>
          <dt>Drafts</dt>
          <dd>{user.counts.drafts}</dd>
        </div>
        <div>
          <dt>Tracked threads</dt>
          <dd>{user.counts.threads}</dd>
        </div>
        <div>
          <dt>User id</dt>
          <dd>{user.id}</dd>
        </div>
      </dl>

      <h3>
        Mailboxes <span className="count">{user.mailboxes.length}</span>
      </h3>
      {user.mailboxes.length === 0 && <p className="muted">None registered.</p>}
      {user.mailboxes.map((m) => (
        <div className="item" key={m.id}>
          <div>
            <strong>{m.address}</strong>
            <span className="meta muted small">
              <span>{cap(m.provider)}</span>
              {m.label && <span>{m.label}</span>}
              <span>Added {date(m.createdAt)}</span>
            </span>
          </div>
          <span className={m.watching ? 'pill good' : 'pill'}>{m.watching ? 'Watching' : 'Not watching'}</span>
        </div>
      ))}

      <div className="line">
        <h3>
          API tokens <span className="count">{user.apiTokens.length - inactive}</span>
        </h3>
        {inactive > 0 && (
          <label className="check">
            <input type="checkbox" checked={old} onChange={(e) => setOld(e.target.checked)} />
            <span>Show {inactive} revoked or expired</span>
          </label>
        )}
      </div>
      {tokens.length === 0 && <p className="muted">No active tokens.</p>}
      {tokens.map((t) => (
        <div className="item" key={t.id}>
          <div>
            <strong>
              {t.name}
              <SendTag sendTo={t.sendTo} />
            </strong>
            <span className="meta muted small">
              {t.appHost ? <span>Connected app: {t.appHost}</span> : <code>{t.prefix}…</code>}
              <span>Created {date(t.createdAt)}</span>
              <span>{t.lastUsedAt ? `Used ${date(t.lastUsedAt)}` : 'Never used'}</span>
              {t.expiresAt && <span>Expires {date(t.expiresAt)}</span>}
            </span>
            <span className="scopes">
              {t.scopes.map((s) => (
                <span className="scope" key={s}>
                  {s}
                </span>
              ))}
            </span>
          </div>
          {!live(t) && <span className="pill bad">{t.revokedAt ? 'Revoked' : 'Expired'}</span>}
        </div>
      ))}

      <Alert>{action.error}</Alert>
      <div className="line actions">
        <div>
          <button type="button" disabled={action.busy} onClick={() => setDisabled(!user.disabled)}>
            {user.disabled ? 'Enable account' : 'Disable account'}
          </button>{' '}
          <span className="muted small">{user.disabled ? 'They sign in again afterwards.' : 'Ends their sessions and revokes their tokens.'}</span>
        </div>
        {!deleting && (
          <button type="button" className="danger" onClick={() => setDeleting(true)}>
            Delete user…
          </button>
        )}
      </div>
      {deleting && (
        <form className="notice bad" onSubmit={remove}>
          <strong>Delete {user.username} for good?</strong>
          <span>
            Removes the account, {user.mailboxes.length} mailbox(es) with stored passwords, {user.apiTokens.length} API token(s),{' '}
            {user.counts.drafts} draft(s) and {user.counts.threads} tracked thread(s). It can’t be undone. Mail at the providers is not touched.
          </span>
          <Field label={`Type ${user.username} to confirm`}>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </Field>
          <div className="row">
            <button type="submit" className="danger" disabled={action.busy || typed !== user.username}>
              Delete user
            </button>
            <button type="button" onClick={() => (setDeleting(false), setTyped(''))}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
