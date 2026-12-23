import type { Db, ObjectId } from 'mongodb';
import type { UploadGrantDoc } from '../db/collections.js';
import { AppError } from '../lib/errors.js';
import { MAX_DRAFT_FILES, safeName, safeType, typeByName, type NewFile } from '../lib/files.js';
import { randomSecret, sha256Hex } from '../lib/tokens.js';
import { claimUploadGrant, findUploadGrant, insertUploadGrant } from '../repositories/upload-grants.js';
import type { DraftService } from './drafts.js';

/**
 * One-time upload links — SPEC §5.3. A model can't type out a PDF, so it gets a link that puts one
 * file on one draft, and whatever can run a command sends the bytes there. The link can do nothing
 * else: it reads nothing and it can't send.
 */

export const UPLOAD_TTL_SECONDS = 600;

export interface UploadService {
  /** The secret is returned here only: the database keeps its hash. */
  issue(
    userId: ObjectId,
    tokenId: ObjectId,
    draftId: ObjectId,
    file: { filename: string; contentType?: string | undefined },
  ): Promise<{ secret: string; expiresAt: Date }>;
  find(secret: string): Promise<UploadGrantDoc | null>;
  /** Attaches the bytes and uses the link up, whether or not the draft takes the file. */
  use(grant: UploadGrantDoc, data: Buffer): Promise<{ draftId: string; rev: number; size: number }>;
}

export function createUploadService(db: Db, drafts: Pick<DraftService, 'get' | 'attach'>): UploadService {
  /**
   * Several files are often uploaded together, and only one change of a draft wins at a time. The
   * link is used up by then, so the others are tried again here: each round at least one gets in.
   */
  async function attach(grant: UploadGrantDoc, file: NewFile) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await drafts.attach(grant.userId, grant.draftId, file);
      } catch (err) {
        if (!(err instanceof AppError && err.code === 'draft_changed') || attempt >= MAX_DRAFT_FILES) throw err;
      }
    }
  }

  return {
    async issue(userId, tokenId, draftId, { filename, contentType }) {
      // Answers 404 for a draft that isn't this user's.
      const draft = await drafts.get(userId, draftId);
      if (draft.status !== 'draft') throw new AppError(409, 'draft_not_editable', 'This draft has been sent and can no longer change');
      const secret = randomSecret('upl');
      const now = new Date();
      const expiresAt = new Date(now.getTime() + UPLOAD_TTL_SECONDS * 1000);
      const name = safeName(filename);
      await insertUploadGrant(db, {
        userId,
        tokenId,
        draftId,
        filename: name,
        contentType: contentType ? safeType(contentType) : typeByName(name),
        secretHash: sha256Hex(secret),
        createdAt: now,
        expiresAt,
      });
      return { secret, expiresAt };
    },

    find: (secret) => findUploadGrant(db, sha256Hex(secret)),

    async use(grant, data) {
      if (!(await claimUploadGrant(db, grant.userId, grant._id))) {
        throw new AppError(401, 'unauthorized', 'This upload link has been used or has expired');
      }
      const { filename, contentType } = grant;
      const draft = await attach(grant, { filename, contentType, data });
      // Nothing from the draft or its other files: this answer reaches a model without the untrusted markers.
      return { draftId: draft.id, rev: draft.rev, size: data.length };
    },
  };
}
