import net, { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getProvider, type MailProvider } from '../src/providers/index.js';
import { imapMailOrganizer } from '../src/services/mail-organizer.js';
import { imapMailReader, previewOf, PREVIEW_CHARS, type MailAccess, type SearchCriteria } from '../src/services/mail-reader.js';

/**
 * The real reader (SPEC §4) through imapflow, against a local fake IMAP server. No provider is
 * contacted. The server does not evaluate searches: each test says which uids a folder answers, and
 * checks the command that was sent.
 */

interface Fake {
  uid: number;
  subject?: string;
  messageId?: string;
  date?: string;
  flags?: string;
  /** Header lines after the generated ones, e.g. Content-Type. */
  headers?: string[];
  body?: string;
  /** Gmail's message id, the same in every folder that shows the message. */
  gmid?: string;
  /** RFC822.SIZE, to pretend a message is large. */
  size?: number;
  structure?: string;
  parts?: Record<string, string>;
}

interface Folder {
  path: string;
  use?: string;
  noselect?: boolean;
  messages: Fake[];
  /** What UID SEARCH answers; default: every message. */
  hits?: number[];
  /** Answer NO to UID SEARCH. */
  refuses?: boolean;
  /** Cut the connection on UID SEARCH. */
  drops?: boolean;
}

let folders: Folder[] = [];
let capabilities = '';
const commands: string[] = [];

const head = (m: Fake) =>
  [`Subject: ${m.subject ?? `s${m.uid}`}`, 'From: Ann <ann@x.test>', 'To: bob@x.test', `Message-ID: ${m.messageId ?? `<m${m.uid}@x>`}`, ...(m.headers ?? []), '', ''].join('\r\n');
const literal = (value: string) => `{${Buffer.byteLength(value)}}\r\n${value}`;
const day = (m: Fake) => m.date ?? `0${(m.uid % 9) + 1}-Jan-2026 10:00:00 +0000`;

function fetchReply(m: Fake, seq: number, items: string): string {
  const out = [`UID ${m.uid}`];
  if (items.includes('X-GM-MSGID') && m.gmid) out.push(`X-GM-MSGID ${m.gmid}`);
  if (items.includes('FLAGS')) out.push(`FLAGS (${m.flags ?? ''})`);
  if (items.includes('INTERNALDATE')) out.push(`INTERNALDATE "${day(m)}"`);
  if (items.includes('RFC822.SIZE')) out.push(`RFC822.SIZE ${m.size ?? Buffer.byteLength(head(m) + (m.body ?? ''))}`);
  if (items.includes('ENVELOPE')) {
    const ann = '(("Ann" NIL "ann" "x.test"))';
    out.push(`ENVELOPE ("${day(m)}" "${m.subject ?? `s${m.uid}`}" ${ann} ${ann} ${ann} ((NIL NIL "bob" "x.test")) NIL NIL NIL "${m.messageId ?? `<m${m.uid}@x>`}")`);
  }
  if (items.includes('BODYSTRUCTURE') && m.structure) out.push(`BODYSTRUCTURE ${m.structure}`);
  if (items.includes('BODY.PEEK[]')) out.push(`BODY[] ${literal(head(m) + (m.body ?? ''))}`);
  if (items.includes('BODY.PEEK[HEADER]')) out.push(`BODY[HEADER] ${literal(head(m))}`);
  if (items.includes('HEADER.FIELDS')) {
    const wanted = (m.headers ?? []).filter((h) => /^content-(type|transfer-encoding):/i.test(h));
    out.push(`BODY[HEADER.FIELDS (CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] ${literal([...wanted, '', ''].join('\r\n'))}`);
  }
  for (const [, part, max] of items.matchAll(/BODY\.PEEK\[(TEXT|[\d.]+)\]<0\.(\d+)>/g)) {
    const content = part === 'TEXT' ? (m.body ?? '') : (m.parts?.[part!] ?? '');
    out.push(`BODY[${part}]<0> ${literal(content.slice(0, Number(max)))}`);
  }
  for (const [, part] of items.matchAll(/BODY\.PEEK\[([\d.]+)\](?!<)/g)) {
    out.push(`BODY[${part}] ${literal(m.parts?.[part!] ?? '')}`);
  }
  return `* ${seq} FETCH (${out.join(' ')})\r\n`;
}

const expand = (set: string) =>
  set.split(',').flatMap((range) => {
    const [a, b = a] = range.split(':').map(Number) as [number, number?];
    return Array.from({ length: b - a + 1 }, (_, i) => a + i);
  });

function startServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('* OK IMAP4rev1 fake ready\r\n');
    let open: Folder | undefined;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        commands.push(line);
        const [tag = '*', first = '', ...rest] = line.split(' ');
        const uidCommand = first.toUpperCase() === 'UID';
        const command = (uidCommand ? (rest.shift() ?? '') : first).toUpperCase();
        const args = rest.join(' ');
        const ok = (text = 'done') => socket.write(`${tag} OK ${text}\r\n`);
        switch (command) {
          case 'CAPABILITY':
            socket.write(`* CAPABILITY IMAP4rev1 SPECIAL-USE${capabilities ? ` ${capabilities}` : ''}\r\n`);
            ok();
            break;
          case 'LIST':
          case 'LSUB': {
            const asked = [...args.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => m[1] ?? m[2])[1] ?? '*';
            for (const f of folders) {
              if (asked !== '*' && asked !== f.path) continue;
              const flags = [f.use ?? '', f.noselect ? '\\Noselect' : ''].filter(Boolean).join(' ');
              socket.write(`* ${command} (${flags}) "/" "${f.path}"\r\n`);
            }
            ok();
            break;
          }
          case 'SELECT':
          case 'EXAMINE': {
            const path = args.replace(/^"|"$/g, '');
            open = folders.find((f) => f.path === path);
            if (!open) {
              socket.write(`${tag} NO [NONEXISTENT] no such mailbox\r\n`);
              break;
            }
            socket.write(`* FLAGS (\\Seen \\Draft)\r\n* ${open.messages.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 1000] ok\r\n`);
            ok(command === 'EXAMINE' ? '[READ-ONLY] done' : '[READ-WRITE] done');
            break;
          }
          case 'SEARCH': {
            if (open?.drops) {
              socket.destroy();
              break;
            }
            if (open?.refuses) {
              socket.write(`${tag} NO cannot search\r\n`);
              break;
            }
            const uidSet = /^UID ([\d,:]+)$/.exec(args)?.[1];
            const gmid = /X-GM-MSGID (\d+)/.exec(args)?.[1];
            const hits = uidSet
              ? (open?.messages ?? []).map((m) => m.uid).filter((u) => expand(uidSet).includes(u))
              : gmid
                ? (open?.messages ?? []).filter((m) => m.gmid === gmid).map((m) => m.uid)
                : (open?.hits ?? open?.messages.map((m) => m.uid) ?? []);
            socket.write(`* SEARCH${hits.map((h) => ` ${h}`).join('')}\r\n`);
            ok();
            break;
          }
          case 'FETCH': {
            const [set = '', ...items] = args.split(' ');
            const uids = expand(set);
            open?.messages.forEach((m, i) => {
              if (uids.includes(m.uid)) socket.write(fetchReply(m, i + 1, items.join(' ')));
            });
            ok();
            break;
          }
          case 'MOVE':
          case 'COPY': {
            // The new uid is the old one plus 100.
            const [set = ''] = args.split(' ');
            const uids = expand(set);
            socket.write(`${tag} OK [COPYUID 1 ${uids.join(',')} ${uids.map((u) => u + 100).join(',')}] done\r\n`);
            break;
          }
          case 'LOGOUT':
            socket.write('* BYE bye\r\n');
            ok();
            socket.end();
            break;
          default:
            ok();
        }
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      }),
    ),
  );
}

describe('imapMailReader against a fake server', () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(() => server.close());
  beforeEach(() => {
    commands.length = 0;
    folders = [];
    capabilities = '';
  });

  const access = (provider: 'gmail' | 'aruba' = 'aruba'): MailAccess => {
    const at: MailProvider = { ...getProvider(provider), imap: { host: '127.0.0.1', port: server.port, secure: false } };
    return { provider: at, address: 'a@x.test', password: 'pw' };
  };
  const criteria = (more: Partial<SearchCriteria> = {}): SearchCriteria => ({ words: [], unread: false, ...more });
  const searches = () => commands.filter((c) => / UID SEARCH /.test(c)).map((c) => c.replace(/^\S+ UID SEARCH /, ''));
  const opened = () => commands.filter((c) => / (EXAMINE|SELECT) /.test(c)).map((c) => c.replace(/^\S+ /, ''));
  const inbox = (...messages: Fake[]): Folder => ({ path: 'INBOX', messages });

  it('lists with a preview of each body, decoded, without quoted lines', async () => {
    folders = [
      inbox(
        { uid: 1, date: '01-Jan-2026 10:00:00 +0000', body: 'Hello there,\r\n> old quoted text\r\nsee you\r\n' },
        {
          uid: 2,
          date: '02-Jan-2026 10:00:00 +0000',
          headers: ['Content-Type: multipart/alternative; boundary=b'],
          body: '--b\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nPerch=C3=A9 no\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>x</p>\r\n--b--\r\n',
        },
        { uid: 3, date: '03-Jan-2026 10:00:00 +0000', headers: ['Content-Type: text/plain', 'Content-Transfer-Encoding: base64'], body: Buffer.from('From base64').toString('base64') },
      ),
    ];
    const list = await imapMailReader.list(access(), { folder: 'INBOX', limit: 10, unread: false });
    expect(list.map((m) => [m.uid, m.preview])).toEqual([[3, 'From base64'], [2, 'Perché no'], [1, 'Hello there, see you']]);
    // Peeked, so nothing is marked read.
    expect(commands.filter((c) => c.includes('BODY[') && !c.includes('PEEK'))).toEqual([]);
  });

  it('search: every word, and each field, in one IMAP query', async () => {
    folders = [inbox({ uid: 1 })];
    await imapMailReader.search(access(), {
      folder: 'INBOX',
      criteria: criteria({ words: ['invoice', 'acme corp', 'q3'], from: 'ann', to: 'bob', subject: 'due', unread: true, since: new Date('2026-01-02'), before: new Date('2026-02-01') }),
      limit: 5,
    });
    const [sent] = searches();
    for (const part of ['TEXT invoice', 'TEXT "acme corp"', 'TEXT q3', 'FROM ann', 'TO bob', 'SUBJECT due', 'UNSEEN', 'SINCE 02-Jan-2026', 'BEFORE 01-Feb-2026']) {
      expect(sent).toContain(part);
    }
    expect(sent).not.toMatch(/\bOR\b/);
    expect(sent).not.toContain('UNDRAFT'); // a named folder is searched as it is
  });

  it('search: quotes and backslashes stay inside the value', async () => {
    folders = [inbox({ uid: 1 })];
    await imapMailReader.search(access(), { folder: 'INBOX', criteria: criteria({ subject: 'a" UNSEEN \\' }), limit: 5 });
    expect(searches()).toEqual(['SUBJECT "a\\" UNSEEN \\\\"']);
  });

  it('search without a folder reads every folder but Drafts, Trash and Spam, INBOX and Sent first', async () => {
    folders = [
      { path: 'Archive', messages: [{ uid: 1, date: '05-Jan-2026 10:00:00 +0000', body: 'old' }] },
      { path: 'Bozze', use: '\\Drafts', messages: [{ uid: 1 }] },
      { path: 'Cestino', use: '\\Trash', messages: [{ uid: 1 }] },
      { path: 'Spam', use: '\\Junk', messages: [{ uid: 1 }] },
      { path: 'Parent', noselect: true, messages: [] },
      { path: 'Inviata', use: '\\Sent', messages: [{ uid: 4, date: '06-Jan-2026 10:00:00 +0000', messageId: '<self@x>', body: 'sent copy' }] },
      inbox({ uid: 7, date: '07-Jan-2026 10:00:00 +0000', messageId: '<self@x>', body: 'newest' }, { uid: 8, date: '01-Jan-2026 10:00:00 +0000', body: 'oldest' }),
    ];
    const res = await imapMailReader.search(access(), { criteria: criteria(), limit: 3 });
    expect(opened().map((c) => c.split(' ')[1]?.replace(/"/g, ''))).toEqual(expect.arrayContaining(['INBOX', 'Inviata', 'Archive']));
    expect(opened().join(' ')).not.toMatch(/Bozze|Cestino|Spam|Parent/);
    expect(opened()[0]).toContain('INBOX');
    expect(searches().every((q) => q === 'UNDRAFT' || q === 'ALL UNDRAFT')).toBe(true);
    // Newest first; the copy of the same message in Sent is left out; each keeps its own folder.
    expect(res.items.map((m) => [m.folder, m.uid, m.preview])).toEqual([['INBOX', 7, 'newest'], ['Archive', 1, 'old'], ['INBOX', 8, 'oldest']]);
    expect(res).toMatchObject({ total: 4, truncated: false });
  });

  it('search on Gmail reads All Mail only', async () => {
    folders = [inbox({ uid: 1 }), { path: '[Gmail]/All Mail', use: '\\All', messages: [{ uid: 9, body: 'x' }] }];
    const res = await imapMailReader.search(access('gmail'), { criteria: criteria({ words: ['x'] }), limit: 5 });
    expect(searches()).toHaveLength(1);
    expect(opened().every((c) => c.includes('All Mail'))).toBe(true);
    expect(res.items.map((m) => [m.folder, m.uid])).toEqual([['[Gmail]/All Mail', 9]]);
  });

  it('a folder that refuses the search is reported as truncated; a single refused one is an error', async () => {
    folders = [inbox({ uid: 1 }), { path: 'Odd', refuses: true, messages: [{ uid: 1 }] }];
    expect(await imapMailReader.search(access(), { criteria: criteria(), limit: 5 })).toMatchObject({ total: 1, truncated: true });
    await expect(imapMailReader.search(access(), { folder: 'Odd', criteria: criteria(), limit: 5 })).rejects.toMatchObject({ statusCode: 502 });
    await expect(imapMailReader.search(access(), { folder: 'Nope', criteria: criteria(), limit: 5 })).rejects.toMatchObject({ statusCode: 404, code: 'folder_not_found' });
  });

  it('search returns the most recently received, not the last filed', async () => {
    folders = [inbox({ uid: 1, date: '20-Jan-2026 10:00:00 +0000' }, { uid: 2, date: '02-Jan-2026 10:00:00 +0000' }, { uid: 3, date: '03-Jan-2026 10:00:00 +0000' })];
    const res = await imapMailReader.search(access(), { criteria: criteria(), limit: 1 });
    expect(res.items.map((m) => m.uid)).toEqual([1]);
    expect(res.total).toBe(3);
  });

  it('a connection lost on a later folder keeps what was found; on the first it is an error', async () => {
    folders = [inbox({ uid: 1 }), { path: 'Huge', drops: true, messages: [{ uid: 1 }] }];
    const res = await imapMailReader.search(access(), { criteria: criteria(), limit: 5 });
    expect(res).toMatchObject({ total: 1, truncated: true });
    expect(res.items.map((m) => [m.folder, m.uid, m.preview])).toEqual([['INBOX', 1, '']]);

    folders = [{ path: 'INBOX', drops: true, messages: [{ uid: 1 }] }, { path: 'Other', messages: [{ uid: 1 }] }];
    await expect(imapMailReader.search(access(), { criteria: criteria(), limit: 5 })).rejects.toMatchObject({ statusCode: 502 });
  });

  it('lists the folders that hold messages', async () => {
    folders = [inbox(), { path: 'Inviata', use: '\\Sent', messages: [] }, { path: 'Parent', noselect: true, messages: [] }];
    expect(await imapMailReader.folders(access())).toEqual([
      { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
      { path: 'Inviata', name: 'Inviata', specialUse: '\\Sent' },
    ]);
  });

  it('a message over 10 MB: headers and text parts are read, attachments are only described', async () => {
    const structure =
      '((("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "QUOTED-PRINTABLE" 14 1 NIL NIL NIL)("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "7BIT" 9 1 NIL NIL NIL) "ALTERNATIVE" ("BOUNDARY" "c") NIL NIL)' +
      '("APPLICATION" "PDF" ("NAME" "big.pdf") NIL NIL "BASE64" 15600000 NIL ("ATTACHMENT" ("FILENAME" "big.pdf")) NIL) "MIXED" ("BOUNDARY" "b") NIL NIL)';
    folders = [
      inbox({
        uid: 5,
        size: 16_000_000,
        headers: ['Content-Type: multipart/mixed; boundary=b', 'References: <a@x> <b@x>'],
        structure,
        parts: { '1.1': 'Caff=C3=A8 ready', '1.2': '<p>no</p>', '2': 'NEVER' },
      }),
    ];
    const message = await imapMailReader.get(access(), { folder: 'INBOX', uid: 5, markSeen: false });
    expect(message).toMatchObject({
      uid: 5,
      subject: 's5',
      messageId: '<m5@x>',
      references: ['<a@x>', '<b@x>'],
      text: 'Caffè ready',
      attachments: [{ filename: 'big.pdf', contentType: 'application/pdf', size: 11_400_000 }],
    });
    const fetched = commands.filter((c) => c.includes('UID FETCH')).join('\n');
    expect(fetched).not.toContain('BODY.PEEK[]');
    expect(fetched).not.toContain('BODY.PEEK[2]');
  });

  it('files: the same index names the same file in a small message and in a large one', async () => {
    const source = [
      'Content-Type: multipart/mixed; boundary=b', '',
      '--b', 'Content-Type: text/plain', '', 'hi',
      '--b', 'Content-Type: text/csv; name="a.csv"', 'Content-Disposition: attachment; filename="a.csv"', 'Content-Transfer-Encoding: base64', '', Buffer.from('a,b').toString('base64'),
      '--b--', '',
    ].join('\r\n');
    const [headerLine = '', , ...rest] = source.split('\r\n');
    folders = [inbox({ uid: 3, headers: [headerLine], body: rest.join('\r\n') })];
    const small = await imapMailReader.files(access(), { folder: 'INBOX', uid: 3 });
    expect(small).toEqual([{ index: 0, filename: 'a.csv', contentType: 'text/csv', size: 3, data: Buffer.from('a,b') }]);

    const structure =
      '(("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 2 1 NIL NIL NIL)' +
      '("TEXT" "CSV" ("NAME" "a.csv") NIL NIL "BASE64" 4 1 NIL ("ATTACHMENT" ("FILENAME" "a.csv")) NIL)' +
      '("APPLICATION" "ZIP" ("NAME" "huge.zip") NIL NIL "BASE64" 16000000 NIL ("ATTACHMENT" ("FILENAME" "huge.zip")) NIL) "MIXED" ("BOUNDARY" "b") NIL NIL)';
    folders = [inbox({ uid: 4, size: 17_000_000, structure, parts: { '1': 'hi', '2': Buffer.from('a,b').toString('base64'), '3': 'NEVER' } })];
    const large = await imapMailReader.files(access(), { folder: 'INBOX', uid: 4 });
    expect(large![0]).toEqual(small![0]);
    expect(large![1]).toMatchObject({ index: 1, filename: 'huge.zip', data: null });
    expect(commands.join('\n')).not.toContain('BODY.PEEK[3]');
    expect(await imapMailReader.files(access(), { folder: 'INBOX', uid: 4 }, 0)).toEqual([small![0]]);
    expect(await imapMailReader.files(access(), { folder: 'INBOX', uid: 99 })).toBeNull();
  });

  it('a large message that is one text part', async () => {
    folders = [inbox({ uid: 6, size: 11_000_000, structure: '("TEXT" "PLAIN" ("CHARSET" "us-ascii") NIL NIL "7BIT" 5 1 NIL NIL NIL)', parts: { '1': 'Hello' } })];
    expect(await imapMailReader.get(access(), { folder: 'INBOX', uid: 6, markSeen: false })).toMatchObject({ text: 'Hello', attachments: [] });
  });

  it('reads several messages over one login, in the order asked, saying what is missing', async () => {
    folders = [inbox({ uid: 1, body: 'one' }, { uid: 2, body: 'two' }), { path: 'Archive', messages: [{ uid: 1, body: 'archived' }] }];
    const res = await imapMailReader.getMany(access(), [
      { folder: 'INBOX', uid: 2 },
      { folder: 'Archive', uid: 1 },
      { folder: 'INBOX', uid: 99 },
      { folder: 'Nope', uid: 1 },
      { folder: 'INBOX', uid: 1 },
    ]);
    expect(res.map((r) => (typeof r === 'string' ? r : r.text.trim()))).toEqual(['two', 'archived', 'not_found', 'folder_not_found', 'one']);
    expect(commands.filter((c) => / (LOGIN|AUTHENTICATE) /.test(c))).toHaveLength(1);
    expect(commands.filter((c) => c.includes('STORE'))).toEqual([]);
  });
});

describe('imapMailOrganizer against a fake server', () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(() => server.close());
  beforeEach(() => {
    commands.length = 0;
    folders = [];
    capabilities = 'MOVE UIDPLUS';
  });

  const access = (provider: 'gmail' | 'aruba' = 'aruba'): MailAccess => {
    const at: MailProvider = { ...getProvider(provider), imap: { host: '127.0.0.1', port: server.port, secure: false } };
    return { provider: at, address: 'a@x.test', password: 'pw' };
  };
  const inbox = (...messages: Fake[]): Folder => ({ path: 'INBOX', messages });
  const trash: Folder = { path: 'Cestino', use: '\\Trash', messages: [] };
  const sent = (name: string) => commands.map((c) => c.replace(/^\S+ /, '')).filter((c) => new RegExp(`^(UID )?${name}\\b`).test(c));
  const at = (uid: number, folder = 'INBOX') => ({ folder, uid });

  it('trash moves to the Trash folder and says the new uid; nothing is expunged', async () => {
    folders = [inbox({ uid: 1 }, { uid: 2 }), trash];
    expect(await imapMailOrganizer.apply(access(), [at(2), at(9), at(1, 'Nope')], { type: 'trash' })).toEqual([
      { folder: 'Cestino', uid: 102 },
      'not_found',
      'folder_not_found',
    ]);
    expect(sent('MOVE')).toEqual(['UID MOVE 2 Cestino']);
    expect(sent('EXPUNGE')).toEqual([]);
    expect(sent('STORE')).toEqual([]);
  });

  it('refuses to move on a server with neither MOVE nor UIDPLUS, and touches nothing', async () => {
    capabilities = '';
    folders = [inbox({ uid: 1 }), trash];
    await expect(imapMailOrganizer.apply(access(), [at(1)], { type: 'trash' })).rejects.toMatchObject({ statusCode: 422, code: 'move_not_supported' });
    for (const command of ['MOVE', 'COPY', 'STORE', 'EXPUNGE']) expect(sent(command), command).toEqual([]);
  });

  it('with UIDPLUS but no MOVE only the named message is expunged', async () => {
    capabilities = 'UIDPLUS';
    folders = [inbox({ uid: 1 }, { uid: 2 }), trash];
    await imapMailOrganizer.apply(access(), [at(1)], { type: 'trash' });
    expect(sent('COPY')).toEqual(['UID COPY 1 Cestino']);
    expect(sent('EXPUNGE')).toEqual(['UID EXPUNGE 1']);
  });

  it('marks read and unread without moving', async () => {
    folders = [inbox({ uid: 1 })];
    expect(await imapMailOrganizer.apply(access(), [at(1)], { type: 'mark_read' })).toEqual([{ folder: 'INBOX', uid: 1 }]);
    await imapMailOrganizer.apply(access(), [at(1)], { type: 'mark_unread' });
    expect(sent('STORE')).toEqual([expect.stringMatching(/^UID STORE 1 \+FLAGS(\.SILENT)? \(\\Seen\)$/), expect.stringMatching(/^UID STORE 1 -FLAGS(\.SILENT)? \(\\Seen\)$/)]);
    expect(sent('MOVE')).toEqual([]);
  });

  it('archive needs an Archive folder; a move needs a folder that exists', async () => {
    folders = [inbox({ uid: 1 }), trash];
    await expect(imapMailOrganizer.apply(access(), [at(1)], { type: 'archive' })).rejects.toMatchObject({ statusCode: 422, code: 'folder_not_found' });
    await expect(imapMailOrganizer.apply(access(), [at(1)], { type: 'move', to: 'Nope' })).rejects.toMatchObject({ statusCode: 404 });
    folders.push({ path: 'Archivio', use: '\\Archive', messages: [] });
    expect(await imapMailOrganizer.apply(access(), [at(1)], { type: 'archive' })).toEqual([{ folder: 'Archivio', uid: 101 }]);
  });

  it('Gmail archive takes the message out of INBOX, also when it was named from All Mail', async () => {
    capabilities = 'MOVE UIDPLUS X-GM-EXT-1';
    const all: Folder = { path: '[Gmail]/All Mail', use: '\\All', messages: [{ uid: 40, gmid: '777' }, { uid: 41, gmid: '888' }] };
    folders = [inbox({ uid: 5, gmid: '777' }), all];
    expect(await imapMailOrganizer.apply(access('gmail'), [at(40, all.path), at(41, all.path)], { type: 'archive' })).toEqual([
      { folder: all.path, uid: 40 },
      { folder: all.path, uid: 41 },
    ]);
    // Only the one that was in INBOX is moved.
    expect(sent('MOVE')).toEqual(['UID MOVE 5 "[Gmail]/All Mail"']);
    commands.length = 0;
    expect(await imapMailOrganizer.apply(access('gmail'), [at(5)], { type: 'archive' })).toEqual([{ folder: all.path, uid: 105 }]);
  });
});

describe('previewOf', () => {
  it('is one short line without link targets', () => {
    expect(previewOf('Hi\n\n[https://t.example/abc] Read   [cid:logo] this\n> quoted')).toBe('Hi Read this');
    expect(previewOf('a'.repeat(500))).toHaveLength(PREVIEW_CHARS);
  });
});
