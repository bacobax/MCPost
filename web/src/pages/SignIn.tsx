import { useState, type FormEvent } from 'react';
import { login, register } from '../api.js';
import { Icon, Mark } from '../icons.js';
import { tr } from '../lang.js';
import { Alert, Field, LanguageSwitch, Notice, Segmented, useAction } from '../ui.js';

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
        <h1>{tr('Il tuo assistente scrive. Tu invii.', 'Your assistant drafts. You send.')}</h1>
        <p>{tr('Tutte le tue caselle in un unico posto, con un assistente che legge, scrive le risposte e lascia a te l’invio, a meno che tu non lo autorizzi.', 'All your mailboxes in one place, with an assistant that reads, writes replies and leaves the sending to you, unless you allow it.')}</p>
        {/* A picture of the idea, not real mail. */}
        <div className="specimen" aria-hidden="true">
          <div className="specimen-ask">
            <Icon name="clock" />
            {tr('Il tuo assistente chiede di inviare questo', 'Your assistant asks to send this')}
          </div>
          <div className="paper">
            <dl>
              <dt>{tr('A', 'To')}</dt>
              <dd>marco@bianchi.example</dd>
              <dt>{tr('Oggetto', 'Subject')}</dt>
              <dd className="paper-subject">{tr('Re: Le mensole in noce', 'Re: The walnut shelves')}</dd>
            </dl>
            <div className="paper-body">{tr('Ciao Marco,\n\nprocedi pure, con le mensole in basso più profonde di 2 cm.', 'Hi Marco,\n\ngo ahead, with the lower shelves 2 cm deeper.')}</div>
          </div>
        </div>
      </section>
      <main className="entry">
        <form onSubmit={submit}>
          <LanguageSwitch />
          {props.connecting && (
            <Notice title={tr('Un’app vuole collegarsi', 'An app wants to connect')}>
              <span>{tr('Accedi per vedere quale app è e scegliere cosa può fare.', 'Sign in to see which app it is and choose what it may do.')}</span>
            </Notice>
          )}
          <Segmented
            label={tr('Accedi o crea un account', 'Sign in or create an account')}
            value={mode}
            onChange={(next) => (setMode(next), clear())}
            options={[
              ['in', tr('Accedi', 'Sign in')],
              ['new', tr('Crea account', 'Create account')],
            ]}
          />
          {creating && (
            <Field label={tr('Codice di invito', 'Invite code')} hint={tr('Chiedilo a chi gestisce questo server.', 'Ask the person who runs this server.')}>
              <input value={invite} onChange={(e) => setInvite(e.target.value)} required />
            </Field>
          )}
          <Field label={tr('Nome utente', 'Username')}>
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
          </Field>
          <Field label="Password" {...(creating ? { hint: tr('Almeno 12 caratteri.', 'At least 12 characters.') } : {})}>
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
            {creating ? tr('Crea account', 'Create account') : tr('Accedi', 'Sign in')}
          </button>
          <a className="muted center small" href="#/admin">
            {tr('Amministrazione del server', 'Server admin')}
          </a>
        </form>
      </main>
    </div>
  );
}
