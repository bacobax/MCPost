/**
 * The server answers in English (SPEC §9.1). These are its errors in Italian, by code; where one code covers
 * different cases, by its message. Anything not here is shown as the server wrote it.
 * No imports: test/web-errors.test.ts checks it against the codes in src/.
 */
export const BY_CODE: Record<string, string> = {
  // Made by the app itself (api.ts).
  network: 'Il server non è raggiungibile.',
  error: 'La richiesta non è riuscita.',

  account_disabled: 'Questo account è disattivato.',
  attachment_missing: 'Un allegato di questa bozza non c’è più: rimuovilo e allegalo di nuovo.',
  attachment_too_large: 'Questo allegato supera i 10 MB: aprilo dalla webmail.',
  attachments_too_large: 'Gli allegati di questa bozza sono troppi o troppo grandi (al massimo 10 MB in tutto).',
  bad_request: 'La richiesta non è valida.',
  client_error: 'La richiesta non è valida.',
  conflict: 'Nel frattempo qualcosa è cambiato: riprova.',
  contact_limit: 'Hai raggiunto il numero massimo di contatti: eliminane uno prima.',
  draft_changed: 'Questa bozza è cambiata da quando l’hai letta: ricontrollala.',
  draft_not_editable: 'Questa bozza è già stata inviata o è in corso di invio.',
  draft_not_sendable: 'Questa bozza è già stata inviata o è in corso di invio.',
  empty_file: 'Il file è vuoto.',
  folder_not_found: 'Questa cartella non esiste nella casella.',
  forbidden: 'Operazione non consentita.',
  insufficient_scope: 'Questo token non ha il permesso necessario.',
  internal_error: 'Errore interno del server.',
  invalid_client: 'Non è stato possibile verificare l’app che chiede l’accesso.',
  invalid_credentials: 'Nome utente o password non corretti.',
  invalid_invite: 'Il codice di invito non è valido, è già stato usato, è stato revocato o è scaduto.',
  invalid_redirect_uri: 'Questo link ti porterebbe a un indirizzo che l’app non ha registrato.',
  invalid_refresh_token: 'La sessione è scaduta: accedi di nuovo.',
  invalid_request: 'La richiesta dell’app non è valida.',
  invalid_target: 'L’app chiede l’accesso a un altro server.',
  mail_server_unreachable: 'Il server di posta non risponde. Riprova tra poco.',
  mailbox_exists: 'Hai già aggiunto questo indirizzo.',
  mailbox_login_failed: 'Il provider ha rifiutato l’accesso: controlla l’indirizzo e la password per le app.',
  method_not_allowed: 'Operazione non consentita.',
  move_not_supported: 'Questo server di posta non può spostare i messaggi in modo sicuro: fallo dalla webmail.',
  no_reply_address: 'Questo messaggio non ha un indirizzo a cui rispondere: scrivi una nuova bozza.',
  not_acceptable: 'La richiesta non è valida.',
  not_found: 'L’elemento non esiste più.',
  payload_too_large: 'Il contenuto inviato è troppo grande.',
  rate_limited: 'Troppe richieste: riprova tra poco.',
  recipient_limit: 'Hai raggiunto il numero massimo di destinatari approvati: rimuovine uno prima.',
  recipient_not_approved: 'Questo token può inviare solo ai destinatari che hai approvato.',
  send_limit: 'È stato raggiunto il limite giornaliero di messaggi inviati dai token.',
  send_not_allowed: 'Questo token non può inviare email.',
  send_rejected: 'Il provider ha rifiutato l’invio del messaggio: controlla i destinatari.',
  send_unconfirmed: 'Il provider non ha confermato l’invio, quindi il messaggio potrebbe essere partito: guarda nella posta inviata prima di inviarlo di nuovo.',
  unauthorized: 'Accesso non valido o scaduto.',
  unsupported_media_type: 'Questo tipo di contenuto non è supportato.',
  unsupported_response_type: 'La richiesta dell’app non è valida.',
  username_taken: 'Questo nome utente è già in uso.',
  validation_failed: 'Alcuni dati non sono validi: controllali e riprova.',
};

export const BY_MESSAGE: Record<string, string> = {
  'API token not found': 'Token API non trovato.',
  'Attachment not found': 'Allegato non trovato.',
  'Contact not found': 'Contatto non trovato.',
  'Current password is incorrect': 'La password attuale non è corretta.',
  'Draft not found': 'Bozza non trovata.',
  'Invite has already been used': 'L’invito è già stato usato.',
  'Invite not found': 'Invito non trovato.',
  'Mailbox not found': 'Casella non trovata.',
  'Message not found': 'Messaggio non trovato.',
  'Recipient not found': 'Destinatario non trovato.',
  'The provider refused the stored login: register the mailbox again': 'Il provider ha rifiutato l’accesso salvato: aggiungi di nuovo la casella.',
  'This conversation changed while it was being tracked: try again': 'La conversazione è cambiata mentre iniziavi a seguirla: riprova.',
  'Thread not found': 'Conversazione non trovata.',
  'User not found': 'Utente non trovato.',
};

const UNITS: Record<string, readonly [one: string, many: string]> = {
  second: ['secondo', 'secondi'],
  minute: ['minuto', 'minuti'],
  hour: ['ora', 'ore'],
};

export function italianError(code: string, message: string): string {
  const wait = code === 'rate_limited' ? /(\d+) (second|minute|hour)s?$/.exec(message) : null;
  if (wait) return `Troppe richieste: riprova tra ${wait[1]} ${UNITS[wait[2]!]![wait[1] === '1' ? 0 : 1]}.`;
  return BY_MESSAGE[message] ?? BY_CODE[code] ?? message;
}
