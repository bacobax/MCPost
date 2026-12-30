/** What a token or a connected app may do: the same choices when creating one (Access) and when connecting one (Authorize). */
import type { SendTo } from '../types.js';
import { Field, Notice } from '../ui.js';
import { SEND_CHOICES } from './Sending.js';

const SCOPES = [
  ['mail:read', 'Read mail', 'List, open and search messages'],
  ['drafts:write', 'Write drafts', 'Create and edit drafts, and ask you to send them'],
  ['threads:read', 'Read tracked conversations', 'See what you follow and its replies'],
  ['threads:write', 'Track conversations', 'Start and stop following them'],
  ['contacts:read', 'Look up contacts', 'Find whose address is whose'],
  ['contacts:write', 'Save contacts', 'Add, change and delete them'],
  ['mailboxes:write', 'Manage mailboxes', 'Add and remove your accounts'],
  ['mail:organize', 'Organise mail', 'Mark read, archive, move, trash. Nothing is deleted for good'],
] as const;

export interface Rights {
  scopes: string[];
  sendTo: SendTo;
  /** A day (yyyy-mm-dd), or '' for never. */
  expiry: string;
}

/** The LLM preset: no mailbox registration, no changes to existing mail, no sending. */
export const ASSISTANT_RIGHTS: Rights = {
  scopes: ['mail:read', 'drafts:write', 'threads:read', 'threads:write', 'contacts:read', 'contacts:write'],
  sendTo: 'none',
  expiry: '',
};

/** As the API takes them. */
export const rightsBody = ({ scopes, sendTo, expiry }: Rights) => ({
  scopes,
  sendTo,
  // The end of the chosen day, in the browser's time zone.
  ...(expiry ? { expiresAt: new Date(`${expiry}T23:59:59`).toISOString() } : {}),
});

export function RightsFields({ rights, onChange }: { rights: Rights; onChange: (rights: Rights) => void }) {
  const { scopes, sendTo, expiry } = rights;
  const toggle = (scope: string, on: boolean) =>
    onChange({
      ...rights,
      scopes: on ? [...scopes, scope] : scopes.filter((s) => s !== scope),
      // Only a draft can be sent.
      sendTo: scope === 'drafts:write' && !on ? 'none' : sendTo,
    });
  return (
    <>
      <fieldset>
        <legend>What it may do</legend>
        {SCOPES.map(([scope, title, hint]) => (
          <label className="check" key={scope}>
            <input type="checkbox" checked={scopes.includes(scope)} onChange={(e) => toggle(scope, e.target.checked)} />
            <span>
              <strong>{title}</strong>
              <small className="muted">{hint}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>Sending mail</legend>
        {SEND_CHOICES.map(([value, title, hint]) => (
          <label className="check" key={value}>
            <input
              type="radio"
              name="send-to"
              checked={sendTo === value}
              disabled={value !== 'none' && !scopes.includes('drafts:write')}
              onChange={() => onChange({ ...rights, sendTo: value })}
            />
            <span>
              <strong>{title}</strong>
              <small className="muted">{hint}</small>
            </span>
          </label>
        ))}
        {!scopes.includes('drafts:write') && <small className="muted">Sending needs “Write drafts”.</small>}
      </fieldset>
      {sendTo === 'anyone' && (
        <Notice tone="warn" title="An email could trick an assistant">
          <span>If a message it reads fools it, it could send your mail or files to a stranger. Only a daily limit would stop it.</span>
        </Notice>
      )}
      <Field label="Expires (optional)">
        <input type="date" value={expiry} onChange={(e) => onChange({ ...rights, expiry: e.target.value })} />
      </Field>
    </>
  );
}
