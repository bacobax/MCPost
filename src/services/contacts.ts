import type { Db, ObjectId } from 'mongodb';
import { AppError } from '../lib/errors.js';
import { approvedAmong } from '../repositories/sending.js';
import {
  contactExists,
  countContacts,
  deleteContact,
  listContacts,
  upsertContact,
  type ContactView,
} from '../repositories/contacts.js';

/**
 * Contacts — SPEC §5.4: whose address is whose, so a person can be named instead of typed out.
 * Only an address book. A token can write it, so nothing here may ever decide who mail can go to
 * (`approved` is read from the user's own list, §5.5), and a draft takes addresses, never names.
 */

export const MAX_CONTACTS = 1000;

export interface Contact extends ContactView {
  /** The user approved this address for tokens that send (§5.5). */
  approved: boolean;
}

export interface SavedContact extends Contact {
  created: boolean;
  /** The address this name had, if this save changed it. */
  previousEmail: string | null;
}

export interface ContactService {
  list(userId: ObjectId, filter: { query?: string | undefined; limit: number }): Promise<{ items: Contact[]; total: number }>;
  /** Creates the contact, or gives the one of that name this address. */
  save(userId: ObjectId, input: { name: string; email: string }): Promise<SavedContact>;
  remove(userId: ObjectId, id: ObjectId): Promise<void>;
}

/** What makes two names the same: not capitals, how a character is encoded, or invisible joiners. */
const keyOf = (name: string) => name.normalize('NFKC').replace(/[\u200c\u200d]/g, '').toLowerCase();

export function createContactService(db: Db): ContactService {
  return {
    async list(userId, { query, limit }) {
      const { items, total } = await listContacts(db, userId, query ? { name: keyOf(query), email: query.toLowerCase() } : null, limit);
      const approved = await approvedAmong(db, userId, items.map((c) => c.email));
      return { items: items.map((c) => ({ ...c, approved: approved.has(c.email) })), total };
    },

    async save(userId, input) {
      const nameKey = keyOf(input.name);
      const email = input.email.toLowerCase();
      // Saves at the same moment can go a little over: the limit only keeps the list from growing without end.
      if ((await countContacts(db, userId)) >= MAX_CONTACTS && !(await contactExists(db, userId, nameKey))) {
        throw new AppError(409, 'contact_limit', `You can have at most ${MAX_CONTACTS} contacts: delete one first`);
      }
      const { contact, previous } = await upsertContact(db, userId, { nameKey, name: input.name, email }, new Date());
      const approved = (await approvedAmong(db, userId, [email])).has(email);
      return { ...contact, approved, created: previous === null, previousEmail: previous === email ? null : previous };
    },

    async remove(userId, id) {
      if (!(await deleteContact(db, userId, id))) throw new AppError(404, 'not_found', 'Contact not found');
    },
  };
}
