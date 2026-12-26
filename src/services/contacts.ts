import type { Db, ObjectId } from 'mongodb';
import { AppError } from '../lib/errors.js';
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
 * Only an address book. A token can write it, so nothing here may ever decide who mail can go to,
 * and a draft takes addresses, never names.
 */

export const MAX_CONTACTS = 1000;

export interface SavedContact extends ContactView {
  created: boolean;
  /** The address this name had, if this save changed it. */
  previousEmail: string | null;
}

export interface ContactService {
  list(userId: ObjectId, filter: { query?: string | undefined; limit: number }): Promise<{ items: ContactView[]; total: number }>;
  /** Creates the contact, or gives the one of that name this address. */
  save(userId: ObjectId, input: { name: string; email: string }): Promise<SavedContact>;
  remove(userId: ObjectId, id: ObjectId): Promise<void>;
}

/** What makes two names the same: not capitals, how a character is encoded, or invisible joiners. */
const keyOf = (name: string) => name.normalize('NFKC').replace(/[\u200c\u200d]/g, '').toLowerCase();

export function createContactService(db: Db): ContactService {
  return {
    list: (userId, { query, limit }) => listContacts(db, userId, query ? { name: keyOf(query), email: query.toLowerCase() } : null, limit),

    async save(userId, input) {
      const nameKey = keyOf(input.name);
      const email = input.email.toLowerCase();
      // Saves at the same moment can go a little over: the limit only keeps the list from growing without end.
      if ((await countContacts(db, userId)) >= MAX_CONTACTS && !(await contactExists(db, userId, nameKey))) {
        throw new AppError(409, 'contact_limit', `You can have at most ${MAX_CONTACTS} contacts: delete one first`);
      }
      const { contact, previous } = await upsertContact(db, userId, { nameKey, name: input.name, email }, new Date());
      return { ...contact, created: previous === null, previousEmail: previous === email ? null : previous };
    },

    async remove(userId, id) {
      if (!(await deleteContact(db, userId, id))) throw new AppError(404, 'not_found', 'Contact not found');
    },
  };
}
