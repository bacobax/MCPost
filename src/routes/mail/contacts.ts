import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { apiTokenContext } from '../../auth/context.js';
import { idParams, toObjectId } from '../../lib/ids.js';
import { contactFields, contactQuery, MAX_CONTACTS_LISTED } from '../../lib/mail-input.js';

/**
 * Contacts — SPEC §5.4. Auth: API token (guard in ./index.ts). The logic is in src/services/contacts.ts.
 *
 * One entry per name and user: { id, name, email, approved, createdAt, updatedAt }. An address may have several names.
 * Being a contact gives no permission. `approved` only shows whether the user put the address on their list of
 * approved recipients (/me/recipients, §5.5), which no token can change.
 */

const contact = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  approved: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const saved = contact.extend({ created: z.boolean(), previousEmail: z.string().nullable() });

const listQuery = z.object({
  query: contactQuery.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_CONTACTS_LISTED).default(50),
});

export const contactRoutes: FastifyPluginAsyncZod = async (app) => {
  const read = { config: { scope: 'contacts:read' as const } };
  const write = { config: { scope: 'contacts:write' as const } };

  /**
   * GET /contacts — the user's contacts, by name.  §5.4
   * Query: query? (part of a name or address; capitals don't matter), limit? (1–200, default 50)
   * 200: { items: Contact[], total }   total = how many match, listed or not
   */
  app.get(
    '/contacts',
    { ...read, schema: { querystring: listQuery, response: { 200: z.object({ items: z.array(contact), total: z.number() }) } } },
    async (request) => app.contactService.list(apiTokenContext(request).user.id, request.query),
  );

  /**
   * PUT /contacts — save whose address this is: a new contact, or a new address for that name.  §5.4
   * Body: { name, email }   name: 1–100 characters on one line; capitals and extra spaces don't make another name.
   * To rename a contact, save the new name and delete the old one.
   * 201 (new) or 200: Contact & { created, previousEmail }   previousEmail = the address it replaced, else null
   * At 1000 contacts a new name is 409 contact_limit; the ones there can still be changed.
   */
  app.put(
    '/contacts',
    { ...write, schema: { body: z.object(contactFields).strict(), response: { 200: saved, 201: saved } } },
    async (request, reply) => {
      const result = await app.contactService.save(apiTokenContext(request).user.id, request.body);
      return reply.code(result.created ? 201 : 200).send(result);
    },
  );

  /** DELETE /contacts/:id — delete a contact. 204. Unknown or another user's → 404.  §5.4 */
  app.delete('/contacts/:id', { ...write, schema: { params: idParams } }, async (request, reply) => {
    await app.contactService.remove(apiTokenContext(request).user.id, toObjectId(request.params.id));
    return reply.code(204).send();
  });
};
