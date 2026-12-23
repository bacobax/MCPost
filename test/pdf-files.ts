import { deflateSync } from 'node:zlib';

/** Small PDFs built by hand for the tests: a catalog, a page tree, Helvetica and one stream per page. */

interface Options {
  /** Adds an /Encrypt entry no empty password opens. */
  locked?: boolean;
}

function assemble(streams: Array<{ data: Buffer; filter?: string }>, { locked }: Options = {}): Buffer {
  const pageIds = streams.map((_, i) => 4 + i * 2);
  const objects: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from(`<< /Type /Pages /Count ${streams.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
  ];
  streams.forEach(({ data, filter }, i) => {
    objects.push(
      Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`),
      Buffer.concat([Buffer.from(`<< /Length ${data.length}${filter ? ` /Filter /${filter}` : ''} >>\nstream\n`), data, Buffer.from('\nendstream')]),
    );
  });
  if (locked) objects.push(Buffer.from(`<< /Filter /Standard /V 1 /R 2 /P -4 /O <${'11'.repeat(32)}> /U <${'22'.repeat(32)}> >>`));

  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n')];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((body, i) => {
    offsets.push(at);
    const object = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    parts.push(object);
    at += object.length;
  });
  const xref = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  const id = `<${'33'.repeat(16)}>`;
  const encrypt = locked ? ` /Encrypt ${objects.length} 0 R /ID [${id} ${id}]` : '';
  parts.push(
    Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${encrypt} >>\nstartxref\n${at}\n%%EOF\n`),
  );
  return Buffer.concat(parts);
}

const draw = (text: string) =>
  Buffer.from(text ? `BT /F1 12 Tf 72 720 Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET` : '0 0 10 10 re f', 'latin1');

/** One page per string; an empty one gets a drawing and no text, like a scan. */
export const pdf = (pages: string[], options: Options = {}) => assemble(pages.map((p) => ({ data: draw(p) })), options);

/** A few kilobytes whose only page unpacks to `megabytes` of text operators. */
export function pdfBomb(megabytes: number): Buffer {
  const line = 'BT /F1 12 Tf 72 720 Td (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) Tj ET\n';
  const data = deflateSync(Buffer.alloc(megabytes * 1024 * 1024, line));
  return assemble([{ data, filter: 'FlateDecode' }]);
}
