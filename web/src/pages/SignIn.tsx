import { useState, type FormEvent } from 'react';
import { login, register } from '../api.js';
import { Alert, Field, useAction } from '../ui.js';

export function SignIn(props: { startError: string | undefined; onSignedIn: () => Promise<void> }) {
  const [creating, setCreating] = useState(false);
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
        setCreating(false);
      }
      await login(username, password);
      await props.onSignedIn();
    });
  };

  const tab = (value: boolean, label: string) => (
    <button type="button" className="tab" aria-pressed={creating === value} onClick={() => (setCreating(value), clear())}>
      {label}
    </button>
  );

  return (
    <div className="centered">
      <main className="narrow">
        <div className="hero">
          <h1>MCPost</h1>
          <span className="muted">Your mail, ready for you and your assistant</span>
        </div>
        <form className="card" onSubmit={submit}>
          <div className="row">
            {tab(false, 'Sign in')}
            {tab(true, 'Create account')}
          </div>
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
        </form>
        <a className="muted center" href="#/admin">
          Server admin
        </a>
      </main>
    </div>
  );
}
