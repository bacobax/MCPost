import MailComposer from 'nodemailer/lib/mail-composer/index.js';

/** What a draft needs to become an RFC 822 message (SPEC §5). */
export interface RenderInput {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  date: Date;
  attachments?: Array<{ filename: string; contentType: string; content: Buffer }>;
}

function compile(d: RenderInput, keepBcc: boolean): Promise<Buffer> {
  const composer = new MailComposer({
    from: d.from,
    to: d.to,
    cc: d.cc,
    bcc: d.bcc,
    subject: d.subject,
    text: d.text,
    messageId: d.messageId,
    date: d.date,
    ...(d.inReplyTo ? { inReplyTo: d.inReplyTo } : {}),
    ...(d.references.length ? { references: d.references } : {}),
    ...(d.attachments?.length ? { attachments: d.attachments } : {}),
  });
  const node = composer.compile();
  node.keepBcc = keepBcc;
  return node.build();
}

/** The copy shown to the user and stored at the provider: keeps Bcc, so the author can see it. */
export const renderDraft = (d: RenderInput) => compile(d, true);

/** What goes over SMTP: no Bcc header (the recipients travel in the envelope only). */
export const renderForSend = (d: RenderInput) => compile(d, false);
