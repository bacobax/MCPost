import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { Binary, MongoServerError, ObjectId, type Db } from 'mongodb';
import type { DraftAttachment, DraftDoc, DraftFileDoc } from '../db/collections.js';
import { AppError } from '../lib/errors.js';
import { tooManyRecipients, withinRecipients } from '../lib/mail-input.js';
import { renderDraft, renderForSend, type RenderInput } from '../lib/draft-render.js';
import { MAX_DRAFT_BYTES, MAX_DRAFT_FILES, safeName, safeType, type NewFile } from '../lib/files.js';
import { forwardText, prefixedSubject, replyRecipients, replyText, replyThreading } from '../lib/reply.js';
import { getProvider } from '../providers/index.js';
import {
  claimDraftForSend,
  deleteDraft,
  deleteDraftFiles,
  findDraft,
  findDraftFiles,
  insertDraft,
  insertDraftFiles,
  listDrafts,
  markDraftSent,
  releaseSendClaim,
  setSendRequest,
  updateDraftContent,
  type DraftContent,
} from '../repositories/drafts.js';
import type { MailAccess, MailReader, MessageFull } from './mail-reader.js';
import type { MailWriter } from './mail-writer.js';
import type { MailboxService } from './mailboxes.js';

/**
 * Drafts — SPEC §5. LLMs can only draft and ask: `send` needs the user's own login session
 * (POST /me/drafts/:id/send). No API token and no MCP tool reaches it.
 * Order of writes: the provider first, then the database, so a provider failure leaves nothing behind
 * and a database failure leaves at most a copy the user can delete in webmail.
 */

export interface DraftView {
  id: string;
  mailboxId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  inReplyTo: string | null;
  references: string[];
  savedToProvider: boolean;
  status: 'draft' | 'sent';
  updatedAt: string;
  /** Names this exact content: sending and editing can require it. */
  rev: number;
  /** Set while the draft waits for the user to send it. */
  sendRequestedAt: string | null;
  /** A reply that goes to a Reply-To address other than the sender's. */
  replyToDiffers: boolean;
  attachments: Array<{ id: string; filename: string; contentType: string; size: number }>;
  /** The draft as ready-to-copy text: headers plus body, without the attached files. */
  rendered: string;
}

export interface CreateDraftInput extends DraftContent {
  replyTo?: { messageId: string } | undefined;
  saveToProvider?: boolean | undefined;
}

/** The message answered or forwarded, and what the user writes above it. */
export interface FromMessageInput {
  folder: string;
  uid: number;
  text: string;
  saveToProvider?: boolean | undefined;
}

export interface DraftService {
  create(userId: ObjectId, mailboxId: ObjectId, input: CreateDraftInput): Promise<DraftView>;
  /** A reply to one message, with the recipients, subject, quote and threading filled in. Sends nothing. */
  reply(userId: ObjectId, mailboxId: ObjectId, input: FromMessageInput & { all: boolean }): Promise<DraftView & { skippedAddresses: string[] }>;
  /** A forward of one message, with its attached files unless told not to. Sends nothing. */
  forward(
    userId: ObjectId,
    mailboxId: ObjectId,
    input: FromMessageInput & { to: string[]; cc: string[]; bcc: string[]; includeAttachments: boolean },
  ): Promise<DraftView & { attachmentsOmitted: number }>;
  /** Adds one file. Like any change, it bumps `rev` and withdraws a send request. */
  attach(userId: ObjectId, id: ObjectId, file: NewFile, rev?: number): Promise<DraftView>;
  /** Copies an attachment of one of the user's own messages onto the draft. */
  attachFromMessage(userId: ObjectId, id: ObjectId, from: { mailboxId: ObjectId; folder: string; uid: number; index: number }, rev?: number): Promise<DraftView>;
  detach(userId: ObjectId, id: ObjectId, attachmentId: ObjectId, rev?: number): Promise<DraftView>;
  file(userId: ObjectId, id: ObjectId, attachmentId: ObjectId): Promise<NewFile>;
  list(userId: ObjectId, filter: { mailboxId?: ObjectId | undefined; status?: 'draft' | 'sent' | undefined }): Promise<DraftView[]>;
  get(userId: ObjectId, id: ObjectId): Promise<DraftView>;
  /** `rev`, when given, must be the current one: else 409 draft_changed. */
  update(userId: ObjectId, id: ObjectId, patch: { [K in keyof DraftContent]?: DraftContent[K] | undefined } & { rev?: number | undefined }): Promise<DraftView>;
  remove(userId: ObjectId, id: ObjectId): Promise<void>;
  /** Asks the user to send it. Sends nothing. */
  requestSend(userId: ObjectId, id: ObjectId): Promise<DraftView>;
  cancelSendRequest(userId: ObjectId, id: ObjectId): Promise<DraftView>;
  /** Only for the user's own session. `rev` is the revision the user read. */
  send(userId: ObjectId, id: ObjectId, rev: number): Promise<{ id: string; status: 'sent'; messageId: string }>;
}

const notFound = () => new AppError(404, 'not_found', 'Draft not found');
const notEditable = () => new AppError(409, 'draft_not_editable', 'This draft was already sent or is being sent');
const tooMuch = () =>
  new AppError(413, 'attachments_too_large', `A draft holds at most ${MAX_DRAFT_FILES} files and ${MAX_DRAFT_BYTES / 1024 / 1024} MB of attachments`);
const fits = (files: Array<{ size: number }>) => files.length <= MAX_DRAFT_FILES && files.reduce((n, f) => n + f.size, 0) <= MAX_DRAFT_BYTES;
const changed = () => new AppError(409, 'draft_changed', 'This draft changed since you read it: check it again');
const notSendable = () => new AppError(409, 'draft_not_sendable', 'This draft was already sent or is being sent');

export function createDraftService(
  db: Db,
  mailboxes: MailboxService,
  reader: MailReader,
  writer: MailWriter,
  log: FastifyBaseLogger,
): DraftService {
  async function accessFor(userId: ObjectId, mailboxId: ObjectId): Promise<MailAccess> {
    const creds = await mailboxes.credentials(userId, mailboxId);
    if (!creds) throw new AppError(404, 'not_found', 'Mailbox not found');
    return { provider: getProvider(creds.provider), address: creds.address, password: creds.password };
  }

  const renderInput = (d: DraftDoc, from: string, date: Date, files: NewFile[] = []): RenderInput => ({
    from, to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, text: d.text,
    messageId: d.messageId, inReplyTo: d.inReplyTo, references: d.references, date,
    attachments: files.map((f) => ({ filename: f.filename, contentType: f.contentType, content: f.data })),
  });

  /** New attachments of a draft: what the draft lists and what goes into `draftFiles`. */
  function fileDocs(userId: ObjectId, mailboxId: ObjectId, draftId: ObjectId, files: NewFile[]) {
    const listed: DraftAttachment[] = [];
    const stored: DraftFileDoc[] = [];
    for (const f of files) {
      const id = new ObjectId();
      listed.push({ id, filename: safeName(f.filename), contentType: safeType(f.contentType), size: f.data.length });
      stored.push({ _id: id, userId, mailboxId, draftId, data: new Binary(f.data) });
    }
    return { listed, stored };
  }

  /** The bytes of a draft's attachments, in order. One that is missing stops whatever needed them. */
  async function filesOf(d: DraftDoc): Promise<NewFile[]> {
    const listed = d.attachments ?? [];
    if (listed.length === 0) return [];
    const stored = await findDraftFiles(db, d.userId, d._id, listed.map((a) => a.id));
    return listed.map((a) => {
      const found = stored.find((f) => f._id.equals(a.id));
      if (!found) throw new AppError(409, 'attachment_missing', 'An attachment of this draft is gone: remove it and attach it again');
      return { filename: a.filename, contentType: a.contentType, data: Buffer.from(found.data.buffer) };
    });
  }

  async function view(d: DraftDoc, from: string): Promise<DraftView> {
    return {
      id: d._id.toHexString(),
      mailboxId: d.mailboxId.toHexString(),
      to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, text: d.text,
      inReplyTo: d.inReplyTo,
      references: d.references,
      savedToProvider: d.providerCopy !== null,
      status: d.status === 'sent' ? 'sent' : 'draft',
      updatedAt: d.updatedAt.toISOString(),
      rev: d.rev ?? 0,
      sendRequestedAt: d.sendRequestedAt?.toISOString() ?? null,
      replyToDiffers: d.replyToDiffers ?? false,
      attachments: (d.attachments ?? []).map((a) => ({ id: a.id.toHexString(), filename: a.filename, contentType: a.contentType, size: a.size })),
      rendered: (await renderDraft(renderInput(d, from, d.updatedAt))).toString('utf8'),
    };
  }

  /** The From address of a draft is its mailbox's address; a draft whose mailbox is gone doesn't exist. */
  async function load(userId: ObjectId, id: ObjectId): Promise<{ doc: DraftDoc; access: MailAccess }> {
    const doc = await findDraft(db, userId, id);
    if (!doc) throw notFound();
    return { doc, access: await accessFor(userId, doc.mailboxId) };
  }

  /** Writes a new draft: at the provider first when asked, then here. */
  async function store(
    userId: ObjectId,
    mailboxId: ObjectId,
    access: MailAccess,
    content: DraftContent,
    threading: { inReplyTo: string | null; references: string[] },
    saveToProvider: boolean | undefined,
    extra: { replyToDiffers?: boolean; files?: NewFile[] } = {},
  ): Promise<DraftView> {
    const now = new Date();
    const draftId = new ObjectId();
    const { listed, stored: fileData } = fileDocs(userId, mailboxId, draftId, extra.files ?? []);
    const doc: DraftDoc = {
      _id: draftId,
      userId,
      mailboxId,
      to: content.to, cc: content.cc, bcc: content.bcc, subject: content.subject, text: content.text,
      messageId: `<${randomUUID()}@${access.address.split('@')[1] ?? 'localhost'}>`,
      inReplyTo: threading.inReplyTo,
      references: threading.references,
      providerCopy: null,
      status: 'draft',
      sendingAt: null,
      sentAt: null,
      createdAt: now,
      updatedAt: now,
      rev: 0,
      sendRequestedAt: null,
      replyToDiffers: extra.replyToDiffers ?? false,
      attachments: listed,
    };

    if (saveToProvider) {
      doc.providerCopy = await writer.saveDraft(access, await renderDraft(renderInput(doc, access.address, now, extra.files)), null);
    }
    const discard = async () => {
      if (doc.providerCopy) await writer.removeDraft(access, doc.providerCopy).catch(() => {});
      await deleteDraftFiles(db, userId, draftId).catch(() => {});
    };
    let stored: 'stored' | 'mailbox_gone';
    try {
      await insertDraftFiles(db, fileData);
      stored = await insertDraft(db, doc);
    } catch (err) {
      await discard();
      throw err instanceof MongoServerError ? new AppError(500, 'internal_error', 'Could not save the draft') : err;
    }
    if (stored === 'mailbox_gone') {
      await discard();
      throw new AppError(404, 'not_found', 'Mailbox not found');
    }
    log.info({ userId: userId.toHexString(), draftId: doc._id.toHexString(), savedToProvider: doc.providerCopy !== null }, 'draft created');
    return view(doc, access.address);
  }

  async function originalMessage(userId: ObjectId, mailboxId: ObjectId, ref: { folder: string; uid: number }): Promise<{ access: MailAccess; original: MessageFull }> {
    const access = await accessFor(userId, mailboxId);
    const original = await reader.get(access, { folder: ref.folder, uid: ref.uid, markSeen: false });
    if (!original) throw new AppError(404, 'not_found', 'Message not found');
    return { access, original };
  }

  async function editable(userId: ObjectId, id: ObjectId, rev: number | undefined): Promise<{ doc: DraftDoc; access: MailAccess }> {
    const loaded = await load(userId, id);
    if (loaded.doc.status !== 'draft') throw notEditable();
    if (rev !== undefined && rev !== (loaded.doc.rev ?? 0)) throw changed();
    return loaded;
  }

  /**
   * Writes a changed draft: the provider copy first (a failure there leaves the draft as it was), then
   * the database, only if nobody changed it meanwhile. It withdraws a pending send request.
   */
  async function commit(userId: ObjectId, access: MailAccess, doc: DraftDoc, next: DraftDoc, added: NewFile[] = []): Promise<DraftView> {
    const rev = doc.rev ?? 0;
    const now = new Date();
    const written: DraftDoc = { ...next, updatedAt: now, rev: rev + 1, sendRequestedAt: null };
    let copy = null;
    if (doc.providerCopy) {
      // Files already stored are read; the ones being added are at hand.
      const known = await filesOf({ ...written, attachments: (written.attachments ?? []).slice(0, (written.attachments ?? []).length - added.length) });
      copy = await writer.saveDraft(access, await renderDraft(renderInput(written, access.address, now, [...known, ...added])), doc.providerCopy);
    }
    const content = {
      to: written.to,
      cc: written.cc,
      bcc: written.bcc,
      subject: written.subject,
      text: written.text,
      replyToDiffers: written.replyToDiffers ?? false,
      attachments: written.attachments ?? [],
    };
    if (!(await updateDraftContent(db, userId, doc._id, content, copy, rev, now))) {
      if (copy) await writer.removeDraft(access, copy).catch(() => {});
      throw (await findDraft(db, userId, doc._id))?.status === 'draft' ? changed() : notEditable();
    }
    return view({ ...written, providerCopy: copy }, access.address);
  }

  async function addFile(userId: ObjectId, access: MailAccess, doc: DraftDoc, file: NewFile): Promise<DraftView> {
    const { listed, stored } = fileDocs(userId, doc.mailboxId, doc._id, [file]);
    const attachments = [...(doc.attachments ?? []), ...listed];
    if (!fits(attachments)) throw tooMuch();
    await insertDraftFiles(db, stored);
    try {
      return await commit(userId, access, doc, { ...doc, attachments }, [{ ...file, filename: listed[0]!.filename, contentType: listed[0]!.contentType }]);
    } catch (err) {
      await deleteDraftFiles(db, userId, doc._id, [listed[0]!.id]).catch(() => {});
      throw err;
    }
  }

  const svc: DraftService = {
    async create(userId, mailboxId, input) {
      const access = await accessFor(userId, mailboxId);

      let inReplyTo: string | null = null;
      let references: string[] = [];
      if (input.replyTo) {
        inReplyTo = input.replyTo.messageId;
        let chain: string[] = [];
        try {
          chain = (await reader.findByMessageId(access, inReplyTo))?.references ?? [];
        } catch {
          // The lookup is a convenience: without it the draft still threads on In-Reply-To.
          log.debug({ mailboxId: mailboxId.toHexString() }, 'reply lookup failed');
        }
        references = [...new Set([...chain, inReplyTo])];
      }

      return store(userId, mailboxId, access, input, { inReplyTo, references }, input.saveToProvider);
    },

    async reply(userId, mailboxId, input) {
      const { access, original } = await originalMessage(userId, mailboxId, input);
      const { to, cc, skipped, replyToDiffers } = replyRecipients(original, access.address, input.all);
      if (to.length === 0) {
        throw new AppError(422, 'no_reply_address', 'This message has no address that can be replied to: write a new draft instead');
      }
      if (!withinRecipients({ to, cc })) throw new AppError(400, 'validation_failed', tooManyRecipients.message);
      const content = { to, cc, bcc: [], subject: prefixedSubject('Re', original.subject), text: replyText(input.text, original) };
      const draft = await store(userId, mailboxId, access, content, replyThreading(original), input.saveToProvider, { replyToDiffers });
      return { ...draft, skippedAddresses: skipped };
    },

    async forward(userId, mailboxId, input) {
      const { access, original } = await originalMessage(userId, mailboxId, input);
      const content = {
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject: prefixedSubject('Fwd', original.subject),
        text: forwardText(input.text, original),
      };
      // The files of the original, as many as fit.
      const files: NewFile[] = [];
      if (input.includeAttachments && original.attachments.length > 0) {
        for (const f of (await reader.files(access, { folder: input.folder, uid: input.uid })) ?? []) {
          if (!f.data) continue;
          const file = { filename: safeName(f.filename), contentType: f.contentType, data: f.data };
          if (fits([...files, file].map((x) => ({ size: x.data.length })))) files.push(file);
        }
      }
      const draft = await store(userId, mailboxId, access, content, { inReplyTo: null, references: [] }, input.saveToProvider, { files });
      return { ...draft, attachmentsOmitted: original.attachments.length - files.length };
    },

    async list(userId, filter) {
      const docs = await listDrafts(db, userId, {
        ...(filter.mailboxId ? { mailboxId: filter.mailboxId } : {}),
        ...(filter.status ? { status: filter.status } : {}),
      });
      // One mailbox lookup per mailbox, not per draft; drafts of a removed mailbox are deleted with it.
      const from = new Map<string, string>();
      for (const d of docs) {
        const key = d.mailboxId.toHexString();
        if (!from.has(key)) from.set(key, (await mailboxes.credentials(userId, d.mailboxId))?.address ?? '');
      }
      return Promise.all(docs.map((d) => view(d, from.get(d.mailboxId.toHexString()) ?? '')));
    },

    async get(userId, id) {
      const { doc, access } = await load(userId, id);
      return view(doc, access.address);
    },

    async update(userId, id, patch) {
      const { doc, access } = await editable(userId, id, patch.rev);
      const next = {
        ...doc,
        to: patch.to ?? doc.to,
        cc: patch.cc ?? doc.cc,
        bcc: patch.bcc ?? doc.bcc,
        subject: patch.subject ?? doc.subject,
        text: patch.text ?? doc.text,
      };
      // The limit is on the draft that results, not on the fields of this edit.
      if ((patch.to || patch.cc || patch.bcc) && !withinRecipients(next)) {
        throw new AppError(400, 'validation_failed', tooManyRecipients.message);
      }
      // The warning is about the address the server picked: it goes when someone picks another.
      if (next.to.join() !== doc.to.join()) next.replyToDiffers = false;
      return commit(userId, access, doc, next);
    },

    async attach(userId, id, file, rev) {
      const { doc, access } = await editable(userId, id, rev);
      return addFile(userId, access, doc, file);
    },

    async attachFromMessage(userId, id, from, rev) {
      const { doc, access } = await editable(userId, id, rev);
      const source = await accessFor(userId, from.mailboxId);
      const found = (await reader.files(source, { folder: from.folder, uid: from.uid }, from.index))?.[0];
      if (!found) throw new AppError(404, 'not_found', 'Attachment not found');
      if (!found.data) throw tooMuch();
      return addFile(userId, access, doc, { filename: safeName(found.filename), contentType: found.contentType, data: found.data });
    },

    async detach(userId, id, attachmentId, rev) {
      const { doc, access } = await editable(userId, id, rev);
      const attachments = (doc.attachments ?? []).filter((a) => !a.id.equals(attachmentId));
      if (attachments.length === (doc.attachments ?? []).length) throw new AppError(404, 'not_found', 'Attachment not found');
      const draft = await commit(userId, access, doc, { ...doc, attachments });
      await deleteDraftFiles(db, userId, id, [attachmentId]).catch(() => {});
      return draft;
    },

    async file(userId, id, attachmentId) {
      const doc = await findDraft(db, userId, id);
      const listed = doc?.attachments?.find((a) => a.id.equals(attachmentId));
      const [stored] = listed ? await findDraftFiles(db, userId, id, [attachmentId]) : [];
      if (!listed || !stored) throw new AppError(404, 'not_found', 'Attachment not found');
      return { filename: listed.filename, contentType: listed.contentType, data: Buffer.from(stored.data.buffer) };
    },

    async remove(userId, id) {
      const doc = await findDraft(db, userId, id);
      if (!doc) throw notFound();
      if (!(await deleteDraft(db, userId, id))) throw notEditable();
      await deleteDraftFiles(db, userId, id);
      if (doc.providerCopy) {
        try {
          await writer.removeDraft(await accessFor(userId, doc.mailboxId), doc.providerCopy);
        } catch {
          log.warn({ draftId: id.toHexString() }, 'draft deleted here, but its provider copy could not be removed');
        }
      }
    },

    async requestSend(userId, id) {
      const { access } = await load(userId, id);
      const doc = await setSendRequest(db, userId, id, new Date());
      if (!doc) throw notSendable();
      log.info({ userId: userId.toHexString(), draftId: id.toHexString() }, 'send requested');
      return view(doc, access.address);
    },

    async cancelSendRequest(userId, id) {
      const { access } = await load(userId, id);
      const doc = await setSendRequest(db, userId, id, null);
      if (!doc) throw notSendable();
      return view(doc, access.address);
    },

    async send(userId, id, rev) {
      const now = new Date();
      const claimed = await claimDraftForSend(db, userId, id, rev, now);
      if (!claimed) {
        const current = await findDraft(db, userId, id);
        if (!current) throw notFound();
        throw current.status === 'draft' && (current.rev ?? 0) !== rev ? changed() : notSendable();
      }
      try {
        const access = await accessFor(userId, claimed.mailboxId);
        const files = await filesOf(claimed);
        const raw = await renderForSend(renderInput(claimed, access.address, now, files));
        const envelopeTo = [...new Set([...claimed.to, ...claimed.cc, ...claimed.bcc])];
        await writer.send(access, { raw, envelopeTo });
        // From here the message is out: the draft is marked sent before any clean-up that may fail.
        // If this write fails the claim simply expires after five minutes; releasing it would allow a second send.
        await markDraftSent(db, userId, id, now).catch((e: unknown) => {
          log.error({ draftId: id.toHexString(), err: e instanceof Error ? e.name : 'unknown' }, 'sent, but the draft could not be marked sent');
        });
        log.info({ userId: userId.toHexString(), draftId: id.toHexString() }, 'draft sent');
        if (!access.provider.savesSentCopy) {
          await writer.saveSent(access, await renderDraft(renderInput(claimed, access.address, now, files))).catch(() => {
            log.warn({ draftId: id.toHexString() }, 'sent, but the copy in Sent could not be saved');
          });
        }
        if (claimed.providerCopy) {
          await writer.removeDraft(access, claimed.providerCopy).catch(() => {
            log.warn({ draftId: id.toHexString() }, 'sent, but the provider draft copy could not be removed');
          });
        }
        // The sent message is in the mailbox now: the copy of its files here is not needed.
        await deleteDraftFiles(db, userId, id).catch(() => {});
        return { id: id.toHexString(), status: 'sent' as const, messageId: claimed.messageId };
      } catch (err) {
        // Nothing was sent (a failure after markDraftSent is swallowed above): the draft can be retried.
        await releaseSendClaim(db, userId, id).catch(() => {});
        throw err;
      }
    },
  };
  return svc;
}
