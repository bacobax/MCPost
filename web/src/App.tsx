import { useEffect, useState } from 'react';
import { ApiError, refresh, session, signOut, watchSignOut } from './api.js';
import { Access } from './pages/Access.js';
import { Admin } from './pages/Admin.js';
import { Drafts } from './pages/Drafts.js';
import { Inbox } from './pages/Inbox.js';
import { Mailboxes } from './pages/Mailboxes.js';
import { SignIn } from './pages/SignIn.js';
import { Threads } from './pages/Threads.js';
import type { Reply } from './types.js';
import { Alert, mayLeave, message } from './ui.js';

const PAGES = [
  ['inbox', 'Inbox'],
  ['tracked', 'Tracked'],
  ['drafts', 'Drafts'],
  ['mailboxes', 'Mailboxes'],
  ['access', 'API access'],
] as const;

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
  const route = useRoute();
  /** undefined = still finding out, null = signed out. */
  const [user, setUser] = useState<string | null>();
  const [reply, setReply] = useState<Reply | null>(null);
  const [error, setError] = useState<string>();

  const loadUser = async () => setUser((await session<{ username: string }>('GET', '/me')).username);

  useEffect(() => {
    watchSignOut(() => setUser(null));
    refresh()
      .then(loadUser)
      .catch((err: unknown) => {
        if (!(err instanceof ApiError) || err.status !== 401) setError(message(err));
        setUser(null);
      });
  }, []);

  // Admin uses only the admin key, so it works signed in or not.
  if (route === 'admin') return <Admin />;
  if (user === undefined) return <p className="loading muted">Loading…</p>;
  if (user === null) {
    return (
      <SignIn
        startError={error}
        onSignedIn={async () => {
          setError(undefined);
          // A link to one draft, from an assistant, survives signing in.
          if (!window.location.hash.startsWith('#/drafts/')) window.location.hash = '#/inbox';
          await loadUser();
        }}
      />
    );
  }

  const [section, sub] = route.split('/');
  const page = PAGES.find(([id]) => id === section)?.[0] ?? 'inbox';
  const replyTo = (next: Reply) => {
    setReply(next);
    window.location.hash = '#/drafts';
  };

  return (
    <div className="shell">
      <nav aria-label="Main">
        <div className="brand">MCPost</div>
        {PAGES.map(([id, label]) => (
          <a key={id} href={`#/${id}`} aria-current={id === page ? 'page' : undefined} onClick={(e) => route === id || mayLeave() || e.preventDefault()}>
            {label}
          </a>
        ))}
        <button
          type="button"
          className="signout"
          onClick={() => {
            if (!mayLeave()) return;
            void signOut().then(
              () => setUser(null),
              (err: unknown) => setError(message(err)),
            );
          }}
        >
          {user} · Sign out
        </button>
        <Alert>{error}</Alert>
      </nav>
      <main>
        {page === 'inbox' && <Inbox onReply={replyTo} />}
        {page === 'tracked' && <Threads onReply={replyTo} />}
        {page === 'drafts' && (
          <Drafts key={sub ?? ''} reply={reply} startNew={sub === 'new'} openId={sub === 'new' ? undefined : sub} onReplyUsed={() => setReply(null)} />
        )}
        {page === 'mailboxes' && <Mailboxes />}
        {page === 'access' && <Access />}
      </main>
    </div>
  );
}
