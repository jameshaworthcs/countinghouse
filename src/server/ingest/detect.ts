// What kind of file is this? Decided from content first, then name.

import path from 'node:path';

export type FileKind = 'csv' | 'xlsx' | 'ofx' | 'qif' | 'santander-txt' | 'pdf' | 'image' | 'unsupported';

export const MEDIA_TYPES: Record<string, string> = {
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.ofx': 'application/x-ofx',
  '.qfx': 'application/x-ofx',
  '.qif': 'application/qif',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
  '.xls': 'application/vnd.ms-excel',
};

/** An old Excel workbook (and other OLE2 files) starts with this. */
const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
/** A ZIP file, as an .xlsx is. */
const ZIP = [0x50, 0x4b, 0x03, 0x04];

export const ACCEPTED_EXTENSIONS = Object.keys(MEDIA_TYPES);
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export function mediaTypeFor(fileName: string, bytes?: Uint8Array): string {
  if (bytes) {
    if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) return 'application/pdf';
    if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return 'image/png';
    if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
    if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
    if (bytes.length > 12 && startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes.subarray(8), [0x57, 0x45, 0x42, 0x50])) return 'image/webp';
    if (bytes.length > 12 && String.fromCharCode(...bytes.subarray(4, 12)).match(/ftyp(heic|heix|mif1|msf1|hevc)/)) return 'image/heic';
  }
  return MEDIA_TYPES[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

function startsWith(bytes: Uint8Array, sig: number[]): boolean {
  return sig.every((b, i) => bytes[i] === b);
}

const isHigh = (b: number | undefined) => b !== undefined && b >= 0x80;
const continues = (b: number | undefined) => b !== undefined && (b & 0xc0) === 0x80;
/** Bytes UTF-8 never has. */
const neverUtf8 = (b: number | undefined) => b === 0xc0 || b === 0xc1 || (b !== undefined && b >= 0xf5);

/**
 * How many bytes from `i` are one damaged character of UTF-8 that nothing in Windows-1252 text looks like: "€", a
 * dash, a curly quote or an emoji with one byte changed or gone. 0 when they are not. (What is left of one is "‚¬",
 * "â" with a sign after it, or "ðŸ" in Windows-1252, which nobody writes; of "é" or "£" it is a letter like any
 * other, which says nothing. Other letters with a sign after them are words: "Niccolò’s".)
 */
function damagedCharacter(bytes: Uint8Array, i: number): number {
  const [a, b, c] = [bytes[i], bytes[i + 1], bytes[i + 2]];
  // Its first byte gone: a "€" that begins with something else.
  if (a === 0x82 && b === 0xac) return 2;
  if (isHigh(a) && b === 0x82 && c === 0xac) return 3;
  // Its last byte changed, or its last or middle one gone; then its middle one changed.
  if (a === 0xe2 && continues(b)) return neverUtf8(c) ? 3 : 2;
  if (a === 0xe2 && c === 0xac) return 3;
  if (a === 0xf0 && b === 0x9f) return continues(c) ? 3 : 2;
  return 0;
}

/** The multi-byte characters in some bytes read as UTF-8, whole and damaged, and the bytes that are not part of any. */
function utf8Evidence(bytes: Uint8Array): { characters: number; damaged: number; stray: number; firstBad: number } {
  let characters = 0;
  let damaged = 0;
  let stray = 0;
  let firstBad = -1;
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i]!;
    if (b < 0x80) {
      i++;
      continue;
    }
    const more = b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : 0;
    const next = bytes[i + 1] ?? 0;
    // Longer forms than needed, surrogates and what is past the last code point are not UTF-8.
    const allowed = more > 0 && !(b === 0xe0 && next < 0xa0) && !(b === 0xed && next > 0x9f) && !(b === 0xf0 && next < 0x90) && !(b === 0xf4 && next > 0x8f);
    let ok = allowed;
    for (let k = 1; ok && k <= more; k++) ok = continues(bytes[i + k]);
    if (ok) {
      characters++;
      i += more + 1;
      continue;
    }
    if (firstBad < 0) firstBad = i;
    const length = damagedCharacter(bytes, i);
    if (length) damaged++;
    else stray++;
    i += length || 1;
  }
  return { characters, damaged, stray, firstBad };
}

const countWord = (n: number) => (n === 1 ? 'A character' : `${n} characters`);
const lineOf = (bytes: Uint8Array, at: number) => bytes.subarray(0, at).reduce((n, b) => n + (b === 0x0a ? 1 : 0), 1);

/**
 * Decode a text export: UTF-8 (with or without BOM), UTF-16 with BOM, else Windows-1252. A UTF-8
 * file with a damaged byte or two is still UTF-8: reading it as Windows-1252 would turn every "é" and
 * "£" in it into two wrong characters. In Windows-1252 text, bytes hardly ever happen to make a
 * UTF-8 character, or most of one, so a file whose bytes make at least as many of those as they leave stray
 * is UTF-8. What cannot be read shows as "\ufffd", and `note` says so, with the line it is on; so it does for a byte
 * that Windows-1252 has no character for.
 */
export function decodeTextFile(bytes: Uint8Array): { text: string; note?: string } {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)) };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)) };
  const marked = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const body = bytes.subarray(marked ? 3 : 0);
  const { characters, damaged, stray, firstBad } = utf8Evidence(body);
  const bad = damaged + stray;
  if (bad && !marked && characters + damaged < stray) {
    const text = new TextDecoder('windows-1252').decode(bytes);
    const none = [0x81, 0x8d, 0x8f, 0x90, 0x9d];
    const unknown = bytes.reduce((n, b) => n + (none.includes(b) ? 1 : 0), 0);
    if (!unknown) return { text };
    const line = lineOf(bytes, bytes.findIndex((b) => none.includes(b)));
    // Not shown as what the decoder makes of them: control characters, which cannot be seen.
    return { text: text.replace(/[\u0081\u008d\u008f\u0090\u009d]/g, '\ufffd'), note: unreadable(unknown, line) };
  }
  const text = new TextDecoder('utf-8').decode(body);
  return bad ? { text, note: unreadable(bad, lineOf(body, firstBad)) } : { text };
}

const unreadable = (n: number, line: number) => `${countWord(n)} in the file could not be read (${n === 1 ? 'on' : 'the first on'} line ${line}) and ${n === 1 ? 'shows' : 'show'} as “\ufffd”: the file is damaged there. Check ${n === 1 ? 'that row' : 'those rows'} against the original.`;

/** `decodeTextFile`'s text alone. */
export const decodeText = (bytes: Uint8Array): string => decodeTextFile(bytes).text;

export function detectKind(fileName: string, bytes: Uint8Array): FileKind {
  const mt = mediaTypeFor(fileName, bytes);
  if (mt === 'application/pdf') return 'pdf';
  if (mt.startsWith('image/')) return 'image';
  const ext = path.extname(fileName).toLowerCase();
  // Spreadsheets: by their bytes, or by name for the HTML tables some banks save as .xls.
  if (startsWith(bytes, OLE2) || (startsWith(bytes, ZIP) && (ext === '.xlsx' || ext === '.xlsm')) || ext === '.xls' || ext === '.xlsx' || ext === '.xlsm') return 'xlsx';
  const head = decodeText(bytes.subarray(0, 4096));
  if (/<OFX>|OFXHEADER|<\?OFX/i.test(head)) return 'ofx';
  if (/^\s*!(Type|Account|Option)/im.test(head)) return 'qif';
  if (/^\s*From:\s*\d{1,2}\/\d{1,2}\/\d{4}\s+to\s+\d{1,2}\/\d{1,2}\/\d{4}/im.test(head) && /Account:/i.test(head)) return 'santander-txt';
  if (ext === '.ofx' || ext === '.qfx') return 'ofx';
  if (ext === '.qif') return 'qif';
  if (ext === '.csv' || ext === '.tsv' || ext === '.txt') return 'csv';
  // Unknown extension but looks like delimited text.
  if (/^[^\n]*[,;\t][^\n]*\n/.test(head)) return 'csv';
  return 'unsupported';
}
