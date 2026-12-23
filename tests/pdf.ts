// A minimal PDF with lines of text, for tests that need a real PDF's text layer (pdftotext reads it).
// Every page line is drawn in Helvetica, one under another.

export function textPdf(lines: string[]): Buffer {
  const esc = (t: string) => t.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  // WinAnsi: £ is octal 243; anything else outside ASCII becomes "?".
  const encode = (t: string) => esc(t.replace(/’/g, "'")).replace(/[^\x20-\x7e]/g, (c) => (c === '£' ? '\\243' : '?'));
  const content = ['BT', '/F1 10 Tf', '12 TL', '40 800 Td', ...lines.map((l) => `(${encode(l)}) '`), 'ET'].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** A piece of text on a page: from the left, down from the top, in points. */
export interface PdfText {
  x: number;
  y: number;
  text: string;
  size?: number;
}

/** A PDF of several A4 landscape pages (842 × 595 points) with text where it is put, in Courier. `pictures`: pages (from 1) with a picture on them too. */
export function placedPdf(pages: PdfText[][], opts: { rotate?: number; pictures?: readonly number[] } = {}): Buffer {
  const esc = (t: string) => t.replace(/’/g, "'").replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/[^\x20-\x7e]/g, (c) => (c === '£' ? '\\243' : '?'));
  const font = 3 + pages.length * 2;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`];
  for (const [i, texts] of pages.entries()) {
    const picture = opts.pictures?.includes(i + 1) ?? false;
    const content = ['BT', ...texts.map((t) => `/F1 ${t.size ?? 8} Tf 1 0 0 1 ${t.x} ${595 - t.y} Tm (${esc(t.text)}) Tj`), 'ET', ...(picture ? ['q 700 0 0 80 40 200 cm /Im1 Do Q'] : [])].join('\n');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595]${opts.rotate ? ` /Rotate ${opts.rotate}` : ''} /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >>${picture ? ` /XObject << /Im1 ${font + 1} 0 R >>` : ''} >> >>`,
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    );
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
  // Eight grey dots by one: what matters is only that the page has a picture.
  if (opts.pictures?.length) objects.push('<< /Type /XObject /Subtype /Image /Width 8 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 8 >>\nstream\n01234567\nendstream');
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Lines of fixed-width text as pages, so a table's columns stay columns (Courier, 4.8 points a character). */
export const linedPdf = (pages: string[][], opts?: Parameters<typeof placedPdf>[1]): Buffer => placedPdf(pages.map((lines) => lines.flatMap((text, i) => (text.trim() ? [{ x: 20 + (text.length - text.trimStart().length) * 4.8, y: 30 + i * 9.6, text: text.trimStart() }] : []))), opts);
