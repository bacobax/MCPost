import { useState, type FormEvent } from 'react';
import { login, register } from '../api.js';
import { Icon, Mark } from '../icons.js';
import { Alert, Field, Notice, Segmented, useAction } from '../ui.js';

export function SignIn(props: { startError: string | undefined; connecting: boolean; onSignedIn: () => Promise<void> }) {
  const [mode, setMode] = useState<'in' | 'new'>('in');
  const creating = mode === 'new';
  const [invite, setInvite] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, run, clear } = useAction();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      if (creating) {
        await register(invite.trim(), username, password);
        // The invite is used up now: from here on a retry is a sign-in.
        setMode('in');
      }
      await login(username, password);
      await props.onSignedIn();
    });
  };

  return (
    <div className="welcome">
      <section className="story">
        <div className="brand">
          <Mark size={32} />
          <span>MCPost</span>
        </div>
        <h1>Your assistant drafts. You send.</h1>
        <p>All your mailboxes in one place, with an assistant that reads, writes replies and leaves the sending to you, unless you allow it.</p>
        {/* A picture of the idea, not real mail. */}
        <div className="specimen" aria-hidden="true">
          <div className="specimen-ask">
            <Icon name="clock" />
            Your assistant asks to send this
          </div>
          <div className="paper">
            <dl>
              <dt>To</dt>
              <dd>marco@bianchi.example</dd>
              <dt>Subject</dt>
              <dd className="paper-subject">Re: The walnut shelves</dd>
            </dl>
            <div className="paper-body">{'Hi Marco,\n\ngo ahead, with the lower shelves 2 cm deeper.'}</div>
          </div>
        </div>
      </section>
      <main className="entry">
        <form onSubmit={submit}>
          {props.connecting && (
            <Notice title="An app wants to connect">
              <span>Sign in to see which app it is and choose what it may do.</span>
            </Notice>
          )}
          <Segmented
            label="Sign in or create an account"
            value={mode}
            onChange={(next) => (setMode(next), clear())}
            options={[
              ['in', 'Sign in'],
              ['new', 'Create account'],
            ]}
          />
          {creating && (
            <Field label="Invite code" hint="Ask the person who runs this server.">
              <input value={invite} onChange={(e) => setInvite(e.target.value)} required />
            </Field>
          )}
          <Field label="Username">
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
          </Field>
          <Field label="Password" {...(creating ? { hint: 'At least 12 characters.' } : {})}>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={creating ? 'new-password' : 'current-password'}
              minLength={creating ? 12 : undefined}
              required
            />
          </Field>
          <Alert>{error ?? props.startError}</Alert>
          <button type="submit" className="primary" disabled={busy}>
            {creating ? 'Create account' : 'Sign in'}
          </button>
          <a className="muted center small" href="#/admin">
            Server admin
          </a>
        </form>
      </main>
    </div>
  );
}
