import { useEffect, useState, type MouseEvent } from 'react';
import { ApiError, mail, refresh, session, signOut, watchSignOut } from './api.js';
import { Icon, Mark, type IconName } from './icons.js';
import { Access } from './pages/Access.js';
import { Admin } from './pages/Admin.js';
import { Authorize } from './pages/Authorize.js';
import { Contacts } from './pages/Contacts.js';
import { Drafts } from './pages/Drafts.js';
import { Inbox } from './pages/Inbox.js';
import { Mailboxes } from './pages/Mailboxes.js';
import { SignIn } from './pages/SignIn.js';
import { Threads } from './pages/Threads.js';
import type { Draft, Reply } from './types.js';
import { tr, useLang } from './lang.js';
import { Alert, LanguageSwitch, mayLeave, message } from './ui.js';

const pages = (): readonly (readonly [id: string, label: string, short: string, icon: IconName])[] => [
  ['inbox', tr('Posta in arrivo', 'Inbox'), tr('Posta', 'Inbox'), 'inbox'],
  ['tracked', tr('Seguite', 'Tracked'), tr('Seguite', 'Tracked'), 'thread'],
  ['drafts', tr('Bozze', 'Drafts'), tr('Bozze', 'Drafts'), 'drafts'],
  ['contacts', tr('Contatti', 'Contacts'), tr('Contatti', 'Contacts'), 'contacts'],
  ['mailboxes', tr('Caselle', 'Mailboxes'), tr('Caselle', 'Mailboxes'), 'mailboxes'],
  ['access', tr('Accesso API', 'API access'), tr('Accesso', 'Access'), 'key'],
];

/** Hash routing: the API owns the plain paths (/drafts, /threads…), so the app never uses them. */
function useRoute() {
  const read = () => window.location.hash.replace(/^#\/?/, '');
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const change = () => setRoute(read());
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  return route;
}

export function App() {
  useLang();
  const route = useRoute();
  /** undefined = still finding out, null = signed out. */
  const [user, setUser] = useState<string | null>();
  const [reply, setReply] = useState<Reply | null>(null);
  const [error, setError] = useState<unknown>();
  /** Drafts an assistant has asked to send. Shown on every screen: it is the one thing waiting on the person. */
  const [waiting, setWaiting] = useState(0);
  /** Bumped to start another new draft when the address already says "new". */
  const [composed, setComposed] = useState(0);
  const [section, sub] = route.split('/');
  /** An app asks to be connected (SPEC §1.8). */
  const authorizing = route.startsWith('authorize?');

  const loadUser = async () => setUser((await session<{ username: string }>('GET', '/me')).username);

  useEffect(() => {
    watchSignOut(() => setUser(null));
    refresh()
      .then(loadUser)
      .catch((err: unknown) => {
        if (!(err instanceof ApiError) || err.status !== 401) setError(err);
        setUser(null);
      });
  }, []);

  // The Drafts screen reports its own count; elsewhere it is asked for here.
  useEffect(() => {
    if (!user) return setWaiting(0);
    if (authorizing || section === 'drafts' || section === 'admin') return;
    let current = true;
    const count = () =>
      void mail<{ items: Draft[] }>('GET', '/drafts').then(
        (res) => current && setWaiting(res.items.filter((d) => d.sendRequestedAt && d.status !== 'sent').length),
        // Only a badge: the screens say what is wrong when something is.
        () => {},
      );
    count();
    window.addEventListener('focus', count);
    return () => {
      current = false;
      window.removeEventListener('focus', count);
    };
  }, [user, section, authorizing]);

  useEffect(() => {
    document.title = waiting ? `(${waiting}) MCPost` : 'MCPost';
  }, [waiting]);

  // Admin uses only the admin key, so it works signed in or not.
  if (route === 'admin') return <Admin />;
  if (user === undefined) {
    return (
      <div className="booting" role="status" aria-label={tr('Caricamento', 'Loading')}>
        <Mark size={44} />
      </div>
    );
  }
  if (user === null) {
    return (
      <SignIn
        startError={error === undefined ? undefined : message(error)}
        connecting={authorizing}
        onSignedIn={async () => {
          setError(undefined);
          // A link to one draft, from an assistant, survives signing in. So does an app asking to be connected.
          if (!/^#\/(drafts\/|authorize\?)/.test(window.location.hash)) window.location.hash = '#/inbox';
          await loadUser();
        }}
      />
    );
  }

  const page = pages().find(([id]) => id === section)?.[0] ?? 'inbox';
  const replyTo = (next: Reply) => {
    setReply(next);
    window.location.hash = '#/drafts';
  };
  const leaveTo = (target: string) => (e: MouseEvent) => {
    if (route !== target && !mayLeave()) e.preventDefault();
  };
  const leave = () => {
    if (!mayLeave()) return;
    void signOut().then(
      () => setUser(null),
      (err: unknown) => setError(err),
    );
  };

  if (authorizing) return <Authorize query={route.slice('authorize?'.length)} username={user} onSwitch={leave} />;

  return (
    <div className="shell">
      <nav className="rail" aria-label={tr('Principale', 'Main')}>
        <div className="brand">
          <Mark />
          <span>MCPost</span>
        </div>
        <a
          className="button primary compose"
          href="#/drafts/new"
          aria-label={tr('Nuova bozza', 'New draft')}
          title={tr('Nuova bozza', 'New draft')}
          onClick={(e) => {
            if (!mayLeave()) return e.preventDefault();
            if (route === 'drafts/new') setComposed((n) => n + 1);
          }}
        >
          <Icon name="plus" />
          <span>{tr('Nuova bozza', 'New draft')}</span>
        </a>
        <div className="destinations">
          {pages().map(([id, label, short, icon]) => (
            <a key={id} href={`#/${id}`} title={label} aria-current={id === page ? 'page' : undefined} onClick={leaveTo(id)}>
              <Icon name={icon} size={20} />
              <span className="wide">{label}</span>
              <span className="narrow">{short}</span>
              {id === 'drafts' && waiting > 0 && (
                <span className="badge ask" aria-label={tr(`${waiting} in attesa che tu invii`, `${waiting} waiting for you to send`)}>
                  {waiting}
                </span>
              )}
            </a>
          ))}
        </div>
        <LanguageSwitch />
        <div className="account">
          <span className="name" title={user}>
            {user}
          </span>
          <button type="button" className="quiet icon-only" aria-label={tr('Esci', 'Sign out')} title={tr('Esci', 'Sign out')} onClick={leave}>
            <Icon name="signout" />
          </button>
        </div>
      </nav>
      <main>
        <Alert>{error !== undefined && message(error)}</Alert>
        {page === 'inbox' && <Inbox onReply={replyTo} />}
        {page === 'tracked' && <Threads onReply={replyTo} />}
        {page === 'drafts' && (
          <Drafts
            key={`${sub ?? ''}/${composed}`}
            reply={reply}
            startNew={sub === 'new'}
            openId={sub === 'new' ? undefined : sub}
            onReplyUsed={() => setReply(null)}
            onWaiting={setWaiting}
          />
        )}
        {page === 'contacts' && <Contacts />}
        {page === 'mailboxes' && <Mailboxes />}
        {page === 'access' && <Access username={user} onSignOut={leave} />}
      </main>
    </div>
  );
}
