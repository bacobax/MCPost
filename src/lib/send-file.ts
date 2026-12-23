import type { FastifyReply } from 'fastify';
import { attachmentHeader, safeType, type NewFile } from './files.js';

/** A file as a download. It came from an email or an upload, so a browser must never render it. */
export function sendFile(reply: FastifyReply, file: NewFile): FastifyReply {
  return reply
    .header('content-type', safeType(file.contentType))
    .header('content-disposition', attachmentHeader(file.filename))
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "default-src 'none'; sandbox")
    .header('cache-control', 'no-store')
    .send(file.data);
}
