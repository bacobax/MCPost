import { useState, type FormEvent, type ReactNode } from 'react';
import { admin } from '../api.js';
import { Mark } from '../icons.js';
import { locale, tr } from '../lang.js';
import { Alert, Confirm, Field, LanguageSwitch, Secret, Segmented, Skeleton, notify, useAction, useLoad, when } from '../ui.js';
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
/** What a status is called on screen. */
const statusLabel = (status: InviteStatus | (typeof USER_STATUSES)[number] | 'all') =>
  ({
    all: tr('Tutti', 'All'),
    open: tr('Aperto', 'Open'),
    used: tr('Usato', 'Used'),
    expired: tr('Scaduto', 'Expired'),
    revoked: tr('Revocato', 'Revoked'),
    enabled: tr('Attivo', 'Enabled'),
    disabled: tr('Disattivato', 'Disabled'),
  })[status];
const date = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' }) : '—');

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
            <h1>{tr('Amministrazione del server', 'Server admin')}</h1>
            <LanguageSwitch />
          </div>
          <form className="panel" onSubmit={submit}>
            <Field label={tr('Token di amministrazione', 'Admin token')} hint={tr('L’ADMIN_TOKEN impostato sul server. Viene tenuto solo finché questa schermata è aperta.', 'The ADMIN_TOKEN set on the server. Kept only while this screen is open.')}>
              <input type="password" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" required />
            </Field>
            <Alert>{login.error}</Alert>
            <button type="submit" className="primary" disabled={login.busy}>
              {tr('Continua', 'Continue')}
            </button>
          </form>
          <a className="muted center" href="#/">
            {tr('Torna all’app', 'Back to the app')}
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
          <h1>{tr('Amministrazione del server', 'Server admin')}</h1>
          <p className="muted">{tr('Account e inviti. Questa chiave non può leggere la posta di nessuno.', 'Accounts and invites. This key can’t read anyone’s mail.')}</p>
        </div>
        <div className="row">
          <LanguageSwitch />
          <button type="button" onClick={() => (invites.reload(), users.reload())}>
            {tr('Aggiorna', 'Refresh')}
          </button>
          <a className="button" href="#/">
            {tr('Esci dall’amministrazione', 'Leave admin')}
          </a>
        </div>
      </header>
      <div className="stack">
        <Segmented
          label={tr('Sezione', 'Section')}
          value={tab}
          onChange={setTab}
          options={(['users', 'invites'] as const).map(
            (t) =>
              [
                t,
                <>
                  {t === 'users' ? tr('Utenti', 'Users') : tr('Inviti', 'Invites')} <span className="count">{(t === 'users' ? users.data : invites.data)?.length ?? '…'}</span>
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
function Grouped<T, S extends InviteStatus | (typeof USER_STATUSES)[number]>(props: {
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
  if (!props.items) return <Skeleton rows={4} label={tr('Caricamento', 'Loading')} />;

  const searched = props.matches && search ? props.items.filter((i) => props.matches!(i, search.toLowerCase())) : props.items;
  const shown = filter === 'all' ? searched : searched.filter((i) => props.statusOf(i) === filter);

  return (
    <>
      <div className="line">
        <div className="chips" role="group" aria-label={tr('Filtra per stato', 'Filter by status')}>
          {(['all', ...props.statuses] as (S | 'all')[]).map((s) => (
            <button type="button" key={s} aria-pressed={filter === s} onClick={() => setFilter(s)}>
              {statusLabel(s)}{' '}
              <span className="count">{s === 'all' ? searched.length : searched.filter((i) => props.statusOf(i) === s).length}</span>
            </button>
          ))}
        </div>
        <div className="row">
          {props.matches && (
            <input type="search" placeholder={tr('Cerca per nome', 'Search by name')} aria-label={tr('Cerca per nome', 'Search by name')} value={search} onChange={(e) => setSearch(e.target.value)} />
          )}
          <label className="check">
            <input type="checkbox" checked={grouped} onChange={(e) => setGrouped(e.target.checked)} />
            <span>{tr('Raggruppa per stato', 'Group by status')}</span>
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
                {statusLabel(status)} <span className="count">{group.length}</span>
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
  const nameOf = (id: string) => props.users.find((u) => u.id === id)?.username ?? tr('un utente eliminato', 'a deleted user');

  return (
    <section className="section">
      <div className="line">
        <h2>{tr('Inviti', 'Invites')}</h2>
        <button
          type="button"
          className="primary"
          disabled={action.busy}
          onClick={() => run(async () => setCode((await admin<{ code: string }>(props.adminKey, 'POST', '/admin/invites')).code), tr('Invito creato', 'Invite created'))}
        >
          {tr('Crea invito', 'Create invite')}
        </button>
      </div>
      {code && <Secret key={code} title={tr('Nuovo codice di invito. Viene mostrato una volta sola.', 'New invite code. Shown only once.')} value={code} />}
      <Alert>{action.error}</Alert>
      <Grouped items={props.invites} statuses={INVITE_STATUSES} statusOf={(i) => i.status} empty={tr('Nessun invito qui.', 'No invites here.')}>
        {(items) => (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">{tr('Creato', 'Created')}</th>
                  <th scope="col">{tr('Dettagli', 'Details')}</th>
                  <th scope="col">{tr('Stato', 'Status')}</th>
                  <th scope="col">{tr('Azioni', 'Actions')}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id}>
                    <th scope="row">{date(i.createdAt)}</th>
                    <td>
                      {i.status === 'used' && `${tr('Usato da', 'Used by')} ${nameOf(i.usedBy ?? '')}, ${date(i.usedAt)}`}
                      {i.status === 'open' && `${tr('Scade il', 'Expires')} ${date(i.expiresAt)}`}
                      {i.status === 'expired' && `${tr('Scaduto il', 'Expired')} ${date(i.expiresAt)}`}
                      {i.status === 'revoked' && `${tr('Revocato il', 'Revoked')} ${date(i.revokedAt)}`}
                    </td>
                    <td>
                      <span className={PILL[i.status]}>{statusLabel(i.status)}</span>
                    </td>
                    <td>
                      <div className="row">
                        {i.status === 'open' && (
                          <button
                            type="button"
                            disabled={action.busy}
                            onClick={() => run(() => admin(props.adminKey, 'DELETE', `/admin/invites/${i.id}`), tr('Invito revocato', 'Invite revoked'))}
                          >
                            {tr('Revoca', 'Revoke')}
                          </button>
                        )}
                        <Confirm
                          label={tr('Elimina', 'Delete')}
                          confirm={tr('Elimina definitivamente', 'Delete for good')}
                          disabled={action.busy}
                          onConfirm={() => run(() => admin(props.adminKey, 'DELETE', `/admin/invites/${i.id}?permanent=true`), tr('Invito eliminato', 'Invite deleted'))}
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
      <h2>{tr('Utenti', 'Users')}</h2>
      <Grouped
        items={props.users}
        statuses={USER_STATUSES}
        statusOf={statusOf}
        matches={(u, search) => u.username.includes(search)}
        empty={tr('Nessun utente qui.', 'No users here.')}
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
                  <span className="muted small">{tr('Iscrizione:', 'Joined')} {when(u.createdAt)}</span>
                  <span className={PILL[statusOf(u)]}>{statusLabel(statusOf(u))}</span>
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
  if (!user) return detail.error ? <Alert>{detail.error}</Alert> : <Skeleton rows={3} label={tr('Caricamento dell’account', 'Loading the account')} />;

  const live = (t: UserDetail['apiTokens'][number]) => !t.revokedAt && (!t.expiresAt || new Date(t.expiresAt) > new Date());
  const tokens = user.apiTokens.filter((t) => old || live(t));
  const inactive = user.apiTokens.filter((t) => !live(t)).length;

  const setDisabled = (disabled: boolean) =>
    void action.run(async () => {
      await admin(props.adminKey, 'PATCH', `/admin/users/${user.id}`, { disabled });
      notify(disabled ? tr(`${user.username}: account disattivato`, `${user.username} disabled`) : tr(`${user.username}: account riattivato`, `${user.username} enabled`));
      props.onChange();
      detail.reload();
    });

  const remove = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      await admin(props.adminKey, 'DELETE', `/admin/users/${user.id}`);
      notify(tr(`${user.username}: account eliminato`, `${user.username} deleted`));
      props.onChange();
    });
  };

  return (
    <div className="person-detail">
      <dl>
        <div>
          <dt>{tr('Iscrizione', 'Joined')}</dt>
          <dd>{date(user.createdAt)}</dd>
        </div>
        <div>
          <dt>{tr('Bozze', 'Drafts')}</dt>
          <dd>{user.counts.drafts}</dd>
        </div>
        <div>
          <dt>{tr('Conversazioni seguite', 'Tracked threads')}</dt>
          <dd>{user.counts.threads}</dd>
        </div>
        <div>
          <dt>{tr('ID utente', 'User id')}</dt>
          <dd>{user.id}</dd>
        </div>
      </dl>

      <h3>
        {tr('Caselle', 'Mailboxes')} <span className="count">{user.mailboxes.length}</span>
      </h3>
      {user.mailboxes.length === 0 && <p className="muted">{tr('Nessuna aggiunta.', 'None registered.')}</p>}
      {user.mailboxes.map((m) => (
        <div className="item" key={m.id}>
          <div>
            <strong>{m.address}</strong>
            <span className="meta muted small">
              <span>{cap(m.provider)}</span>
              {m.label && <span>{m.label}</span>}
              <span>{tr('Aggiunta il', 'Added')} {date(m.createdAt)}</span>
            </span>
          </div>
          <span className={m.watching ? 'pill good' : 'pill'}>{m.watching ? tr('Controllo attivo', 'Watching') : tr('Controllo non attivo', 'Not watching')}</span>
        </div>
      ))}

      <div className="line">
        <h3>
          {tr('Token API', 'API tokens')} <span className="count">{user.apiTokens.length - inactive}</span>
        </h3>
        {inactive > 0 && (
          <label className="check">
            <input type="checkbox" checked={old} onChange={(e) => setOld(e.target.checked)} />
            <span>{tr(`Mostra revocati o scaduti (${inactive})`, `Show ${inactive} revoked or expired`)}</span>
          </label>
        )}
      </div>
      {tokens.length === 0 && <p className="muted">{tr('Nessun token attivo.', 'No active tokens.')}</p>}
      {tokens.map((t) => (
        <div className="item" key={t.id}>
          <div>
            <strong>
              {t.name}
              <SendTag sendTo={t.sendTo} />
            </strong>
            <span className="meta muted small">
              {t.appHost ? <span>{tr('App collegata:', 'Connected app:')} {t.appHost}</span> : <code>{t.prefix}…</code>}
              <span>{tr('Creato il', 'Created')} {date(t.createdAt)}</span>
              <span>{t.lastUsedAt ? `${tr('Ultimo uso:', 'Used')} ${date(t.lastUsedAt)}` : tr('Mai usato', 'Never used')}</span>
              {t.expiresAt && <span>{tr('Scadenza:', 'Expires')} {date(t.expiresAt)}</span>}
            </span>
            <span className="scopes">
              {t.scopes.map((s) => (
                <span className="scope" key={s}>
                  {s}
                </span>
              ))}
            </span>
          </div>
          {!live(t) && <span className="pill bad">{t.revokedAt ? tr('Revocato', 'Revoked') : tr('Scaduto', 'Expired')}</span>}
        </div>
      ))}

      <Alert>{action.error}</Alert>
      <div className="line actions">
        <div>
          <button type="button" disabled={action.busy} onClick={() => setDisabled(!user.disabled)}>
            {user.disabled ? tr('Riattiva account', 'Enable account') : tr('Disattiva account', 'Disable account')}
          </button>{' '}
          <span className="muted small">{user.disabled ? tr('Poi dovrà accedere di nuovo.', 'They sign in again afterwards.') : tr('Chiude le sue sessioni e revoca i suoi token.', 'Ends their sessions and revokes their tokens.')}</span>
        </div>
        {!deleting && (
          <button type="button" className="danger" onClick={() => setDeleting(true)}>
            {tr('Elimina utente…', 'Delete user…')}
          </button>
        )}
      </div>
      {deleting && (
        <form className="notice bad" onSubmit={remove}>
          <strong>{tr(`Eliminare ${user.username} definitivamente?`, `Delete ${user.username} for good?`)}</strong>
          <span>
            {tr(
              `Rimuove l’account e tutto ciò che contiene. Caselle con le password salvate: ${user.mailboxes.length}; token API: ${user.apiTokens.length}; bozze: ${user.counts.drafts}; conversazioni seguite: ${user.counts.threads}. Non si può annullare. La posta presso i provider non viene toccata.`,
              `Removes the account, ${user.mailboxes.length} mailbox(es) with stored passwords, ${user.apiTokens.length} API token(s), ${user.counts.drafts} draft(s) and ${user.counts.threads} tracked thread(s). It can’t be undone. Mail at the providers is not touched.`,
            )}
          </span>
          <Field label={tr(`Scrivi ${user.username} per confermare`, `Type ${user.username} to confirm`)}>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </Field>
          <div className="row">
            <button type="submit" className="danger" disabled={action.busy || typed !== user.username}>
              {tr('Elimina utente', 'Delete user')}
            </button>
            <button type="button" onClick={() => (setDeleting(false), setTyped(''))}>
              {tr('Annulla', 'Cancel')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
