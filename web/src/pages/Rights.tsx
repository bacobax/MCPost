/** What a token or a connected app may do: the same choices when creating one (Access) and when connecting one (Authorize). */
import { tr } from '../lang.js';
import type { SendTo } from '../types.js';
import { Field, Notice } from '../ui.js';
import { sendChoices } from './Sending.js';

const scopeChoices = () =>
  [
    ['mail:read', tr('Leggere la posta', 'Read mail'), tr('Elencare, aprire e cercare i messaggi', 'List, open and search messages')],
    ['drafts:write', tr('Scrivere bozze', 'Write drafts'), tr('Creare e modificare bozze, e chiederti di inviarle', 'Create and edit drafts, and ask you to send them')],
    ['threads:read', tr('Leggere le conversazioni seguite', 'Read tracked conversations'), tr('Vedere cosa segui e le relative risposte', 'See what you follow and its replies')],
    ['threads:write', tr('Seguire conversazioni', 'Track conversations'), tr('Iniziare e smettere di seguirle', 'Start and stop following them')],
    ['contacts:read', tr('Cercare contatti', 'Look up contacts'), tr('Trovare di chi è un indirizzo', 'Find whose address is whose')],
    ['contacts:write', tr('Salvare contatti', 'Save contacts'), tr('Aggiungerli, modificarli ed eliminarli', 'Add, change and delete them')],
    ['mailboxes:write', tr('Gestire le caselle', 'Manage mailboxes'), tr('Aggiungere e rimuovere i tuoi account', 'Add and remove your accounts')],
    ['mail:organize', tr('Organizzare la posta', 'Organise mail'), tr('Segnare come letti, archiviare, spostare, cestinare. Niente viene eliminato definitivamente', 'Mark read, archive, move, trash. Nothing is deleted for good')],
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
        <legend>{tr('Cosa può fare', 'What it may do')}</legend>
        {scopeChoices().map(([scope, title, hint]) => (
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
        <legend>{tr('Invio della posta', 'Sending mail')}</legend>
        {sendChoices().map(([value, title, hint]) => (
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
        {!scopes.includes('drafts:write') && <small className="muted">{tr('Per inviare serve “Scrivere bozze”.', 'Sending needs “Write drafts”.')}</small>}
      </fieldset>
      {sendTo === 'anyone' && (
        <Notice tone="warn" title={tr('Un’email potrebbe ingannare un assistente', 'An email could trick an assistant')}>
          <span>{tr('Se un messaggio che legge lo inganna, potrebbe inviare la tua posta o i tuoi file a uno sconosciuto. Solo un limite giornaliero lo fermerebbe.', 'If a message it reads fools it, it could send your mail or files to a stranger. Only a daily limit would stop it.')}</span>
        </Notice>
      )}
      <Field label={tr('Scadenza (facoltativa)', 'Expires (optional)')}>
        <input type="date" value={expiry} onChange={(e) => onChange({ ...rights, expiry: e.target.value })} />
      </Field>
    </>
  );
}
