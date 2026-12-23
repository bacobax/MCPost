import { z } from 'zod';
import type { MessageFull } from '../services/mail-reader.js';

/**
 * What the server fills in for a reply or a forward — SPEC §5.1. Everything it takes comes from an
 * email, which anyone may have written: addresses are checked like typed ones, header text is kept to
 * one line, and nothing goes out without the user reading it.
 */

/** The longest draft text (the same limit as for a typed draft). */
const MAX_TEXT = 200_000;
const MAX_SUBJECT = 500;
/** References kept, the newest last. */
const MAX_REFERENCES = 20;

const email = z.email().max(254);
const MESSAGE_ID = /^<[^<>\s]{1,500}>$/;

// eslint-disable-next-line no-control-regex
const oneLine = (value: string) => value.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim();

/** "Ann Rossi <ann@x.it>" → "ann@x.it". The address is what stands in the last angle brackets. */
export const addressOf = (formatted: string): string => (/<([^<>]*)>\s*$/.exec(formatted)?.[1] ?? formatted).trim();

/** Bare, valid addresses, each once. What can't be used is listed, so the user can be told. */
function usable(formatted: string[], seen: Set<string>, skipped: string[]): string[] {
  const out: string[] = [];
  for (const entry of formatted) {
    const address = addressOf(entry);
    if (!email.safeParse(address).success) {
      if (oneLine(entry)) skipped.push(oneLine(entry).slice(0, 300));
      continue;
    }
    const key = address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(address);
    }
  }
  return out;
}

export interface ReplyRecipients {
  to: string[];
  cc: string[];
  /** Addresses of the original that can't be written to. */
  skipped: string[];
  /** The reply goes where Reply-To says, which is not the address the message came from. */
  replyToDiffers: boolean;
}

/**
 * To the Reply-To, else the sender; `all` adds the other recipients in Cc. A reply to one's own sent
 * message goes to the people it was sent to. The mailbox's own address is never added by itself.
 */
export function replyRecipients(original: Pick<MessageFull, 'from' | 'to' | 'cc' | 'replyTo'>, self: string, all: boolean): ReplyRecipients {
  const own = self.toLowerCase();
  const skipped: string[] = [];
  const fromSelf = original.from.some((a) => addressOf(a).toLowerCase() === own);
  const primary = fromSelf ? original.to : original.replyTo.length > 0 ? original.replyTo : original.from;

  const seen = new Set<string>([own]);
  let to = usable(primary, seen, skipped);
  // A message to oneself: the reply goes to oneself.
  if (to.length === 0 && primary.some((a) => addressOf(a).toLowerCase() === own)) to = [self];
  const cc = all ? usable(fromSelf ? original.cc : [...original.to, ...original.cc], seen, skipped) : [];

  const senders = new Set(original.from.map((a) => addressOf(a).toLowerCase()));
  const replyToDiffers = !fromSelf && original.replyTo.length > 0 && to.some((a) => !senders.has(a.toLowerCase()));
  return { to, cc, skipped, replyToDiffers };
}

/** "Re: x" or "Fwd: x", without stacking the same prefix. */
export function prefixedSubject(kind: 'Re' | 'Fwd', subject: string): string {
  const clean = oneLine(subject);
  const already = kind === 'Re' ? /^re\s*:/i : /^(fwd?|i)\s*:/i;
  return (already.test(clean) ? clean : `${kind}: ${clean}`).slice(0, MAX_SUBJECT);
}

/** Puts `rest` after the typed text, cut so the whole draft stays within the text limit. */
function append(text: string, rest: string): string {
  const out = text ? `${text}\n\n${rest}` : rest;
  if (out.length <= MAX_TEXT) return out;
  const mark = '\n[…]';
  return out.slice(0, Math.max(text.length, MAX_TEXT - mark.length)) + (text.length < MAX_TEXT - mark.length ? mark : '');
}

const sentOn = (date: string | null) => (date ? new Date(date).toUTCString() : 'an unknown date');

export function replyText(text: string, original: MessageFull): string {
  const quoted = original.text
    .replace(/\s+$/, '')
    .split(/\r?\n/)
    .map((line) => (line.startsWith('>') ? `>${line}` : `> ${line}`))
    .join('\n');
  return append(text, `On ${sentOn(original.date)}, ${oneLine(original.from.join(', '))} wrote:\n${quoted}`);
}

export function forwardText(text: string, original: MessageFull): string {
  const header = [
    '---------- Forwarded message ----------',
    `From: ${oneLine(original.from.join(', '))}`,
    `Date: ${sentOn(original.date)}`,
    `Subject: ${oneLine(original.subject)}`,
    `To: ${oneLine(original.to.join(', '))}`,
    ...(original.cc.length > 0 ? [`Cc: ${oneLine(original.cc.join(', '))}`] : []),
  ].join('\n');
  return append(text, `${header}\n\n${original.text}`);
}

/** In-Reply-To and References for a reply, from the original itself. */
export function replyThreading(original: Pick<MessageFull, 'messageId' | 'inReplyTo' | 'references'>): {
  inReplyTo: string | null;
  references: string[];
} {
  const valid = (id: string | null): id is string => id !== null && MESSAGE_ID.test(id);
  const inReplyTo = valid(original.messageId) ? original.messageId : null;
  const chain = original.references.length > 0 ? original.references : [original.inReplyTo];
  const references = [...new Set([...chain, inReplyTo].filter(valid))].slice(-MAX_REFERENCES);
  return { inReplyTo, references };
}
