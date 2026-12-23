import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUploadSecret } from '../auth/guards.js';
import { AppError } from '../lib/errors.js';
import { MAX_DRAFT_BYTES } from '../lib/files.js';
import { rateLimitHook } from '../plugins/rate-limit.js';

/**
 * The file behind a one-time upload link — SPEC §5.3. The link is made by the MCP tool
 * `create_upload_link`; its secret comes in the Authorization header, never in the address, which
 * ends up in logs. No other credential works here, and this one works nowhere else.
 */

const uploaded = z.object({ draftId: z.string(), rev: z.number(), size: z.number() });

export const uploadRoutes: FastifyPluginAsyncZod = async (app) => {
  // Before the guard, so guesses are counted.
  app.addHook('onRequest', rateLimitHook(app, 'uploads', app.config.rateLimit.mailMax, app.config.rateLimit.window));
  app.addHook('onRequest', requireUploadSecret);
  // The body is the file, whatever type the client claims: a .json file must not be parsed, and
  // curl calls everything a form unless told otherwise.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  /**
   * POST /uploads — put one file on the draft the link was made for.  §5.3
   * Auth: `Bearer upl_…`, once, for 10 minutes. Body: the bytes of the file. At most 10 MB.
   * 201: { draftId, rev, size }     The draft's `rev` goes up and a pending send request is withdrawn.
   * Empty → 400 empty_file (the link stays usable). Used, expired or unknown → 401. Too much for the
   * draft → 413 attachments_too_large; sent draft → 409 draft_not_editable; deleted draft → 404.
   */
  app.post('/uploads', { bodyLimit: MAX_DRAFT_BYTES, schema: { response: { 201: uploaded } } }, async (request, reply) => {
    const body = request.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw new AppError(400, 'empty_file', 'Send the bytes of the file as the request body');
    }
    return reply.code(201).send(await app.uploadService.use(request.upload!, body));
  });
};
