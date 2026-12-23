// A PDF's pages as pictures, for the review page to show beside what was read, and where the words on
// them are (docs/INGESTION.md, "A PDF's pages"). Poppler does both, on this machine: `pdfinfo` for the
// pages, `pdftoppm` for the pictures, `pdftotext -bbox-layout` for the words.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Limiter } from '../fsutil';
import { StoreError } from '../store';
import { runProcess } from './claude-cli';
import { KeyedLock } from './locks';

/** Dots per inch: as the local model is shown them (./inference-read.ts), clear on a phone's screen. */
const DPI = 150;
/** The longest side a picture can have: a page of any size says it is, up to 200 inches. */
const MAX_PIXELS = 4000;
const TIMEOUT_MS = 30_000;
/** Pages past this are not shown one by one: open the document itself. */
const MAX_PAGES = 2000;

/** Pictures are made two at a time, whoever asks: each takes a processor to itself. */
const renders = new Limiter(2);
/** One page asked for twice at once is drawn once. */
const drawing = new KeyedLock();

export interface PdfInfo {
  pageCount: number;
  /** Each page's size in points, upright as it is shown. */
  pages: { width: number; height: number }[];
}

/** One of Poppler's programs, on a PDF. */
const poppler = (bin: 'pdfinfo' | 'pdftoppm' | 'pdftotext', args: string[], file: string) =>
  runProcess(bin, args, { cwd: path.dirname(file), timeoutMs: TIMEOUT_MS }).catch((err: Error) => {
    throw new StoreError(`The PDF’s pages cannot be shown here (${(err as NodeJS.ErrnoException).code === 'ENOENT' ? `${bin} is not installed` : err.message}): open the document itself.`, 501);
  });

/**
 * An import can be committed or discarded while its pages are looked at: its file moves, and its pictures
 * go. Whatever then fails, and however (a program is "not found" when the folder it is run in is gone), the
 * page is not there any more, and nothing is wrong with the PDF or with this machine.
 */
async function whileThere<T>(paths: readonly string[], work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    for (const p of paths) if (!(await stat(p).then(() => true, () => false))) throw new StoreError('Document not available', 404);
    throw err;
  }
}

async function info(file: string, range?: [from: number, to: number]): Promise<string> {
  const r = await poppler('pdfinfo', [...(range ? ['-box', '-f', String(range[0]), '-l', String(range[1])] : []), file], file);
  if (r.code !== 0) throw new StoreError('The PDF could not be opened (it may be locked with a password, or damaged): open the document itself.', 422);
  return r.stdout;
}

export async function pdfInfo(file: string): Promise<PdfInfo> {
  const text = await whileThere([file], () => info(file, [1, MAX_PAGES]));
  const pageCount = Math.min(MAX_PAGES, Number(/^Pages:\s+(\d+)/m.exec(text)?.[1] ?? 0));
  if (!pageCount) throw new StoreError('The PDF has no pages.', 422);
  return { pageCount, pages: Array.from({ length: pageCount }, (_, i) => sizeIn(text, i + 1)).map(({ width, height }) => ({ width, height })) };
}

const formIn = (text: string) => !/^Form:\s+none\s*$/m.test(text) && /^Form:/m.test(text);

/** Whether a PDF has form fields; false when it cannot be told. */
export async function hasFormFields(file: string): Promise<boolean> {
  return info(file).then(formIn, () => false);
}

/**
 * A page's size in points, upright as it is shown (a page can say it is turned), from what `pdfinfo`
 * says. Its media box: what `pdftoppm` draws and `pdftotext` places words on, whatever part of it the
 * page asks to be shown cropped to.
 */
function sizeIn(text: string, page: number): { width: number; height: number; turned: boolean } {
  const box = new RegExp(`^Page\\s+(?:${page} )?MediaBox:\\s+([-\\d.]+)\\s+([-\\d.]+)\\s+([-\\d.]+)\\s+([-\\d.]+)`, 'm').exec(text);
  const turned = new RegExp(`^Page\\s+(?:${page} )?rot:\\s+(?:90|270)\\s*$`, 'm').test(text);
  const [w, h] = box ? [Math.abs(Number(box[3]) - Number(box[1])), Math.abs(Number(box[4]) - Number(box[2]))] : [595, 842];
  return { width: turned ? h : w, height: turned ? w : h, turned };
}

const pageSize = async (file: string, page: number) => sizeIn(await info(file, [page, page]), page);

/** Page `page` (from 1) of a PDF as a PNG, drawn into `out`. */
async function draw(file: string, page: number, out: string): Promise<void> {
  const { width, height } = await pageSize(file, page);
  const longest = (Math.max(width, height) / 72) * DPI;
  const scale = longest > MAX_PIXELS ? ['-scale-to', String(MAX_PIXELS)] : ['-r', String(DPI)];
  // Drawn beside where it goes, then moved: a page half drawn is never shown.
  const part = path.join(path.dirname(out), `part-${randomBytes(6).toString('hex')}`);
  try {
    const r = await renders.run(() => poppler('pdftoppm', [...scale, '-png', '-f', String(page), '-l', String(page), '-singlefile', file, part], file));
    if (r.code !== 0) throw new StoreError(`Page ${page} could not be drawn: open the document itself.`, 422);
    await rename(`${part}.png`, out);
  } finally {
    await rm(`${part}.png`, { force: true });
  }
}

/** Page `page` of a PDF as a PNG, kept in `dir` (one import's own) for the next time it is asked for. */
export async function renderPage(file: string, page: number, dir: string): Promise<Buffer> {
  const out = path.join(dir, `page-${page}.png`);
  return drawing.run(out, () =>
    whileThere([file, dir], async () => {
      if (!(await stat(out).then((f) => f.isFile(), () => false))) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await draw(file, page, out);
      }
      return readFile(out);
    }),
  );
}

/** A line of words on a page, and its place: fractions of the page's width and height, from its top left. */
export interface PageLine {
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e: string) => (e.startsWith('#') ? String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e.toLowerCase()] ?? all)));
const plain = (s: string) => s.toLowerCase().replace(/[‐‑‒–—―−]/g, '-').replace(/[\s,£$€]+/g, '');

/** The lines of words on a page, or (with `query`) those with it in, spaces, commas and currency signs aside. */
export async function pageLines(file: string, page: number, query?: string): Promise<PageLine[]> {
  const { turned, r } = await whileThere([file], async () => {
    const size = await pageSize(file, page);
    const text = await poppler('pdftotext', ['-bbox-layout', '-f', String(page), '-l', String(page), file, '-'], file);
    if (text.code !== 0) throw new StoreError(`The words on page ${page} could not be read.`, 422);
    return { turned: size.turned, r: text };
  });
  const size = /<page width="([\d.]+)" height="([\d.]+)"/.exec(r.stdout);
  if (!size) return [];
  // A page that says it is turned gives its size as it was before, and its words' places as they are shown.
  const [width, height] = turned ? [Number(size[2]), Number(size[1])] : [Number(size[1]), Number(size[2])];
  if (!width || !height) return [];
  const wanted = query === undefined ? undefined : plain(query);
  const part = (n: number, of: number) => Math.round(Math.min(1, Math.max(0, n / of)) * 100_000) / 100_000;
  const out: PageLine[] = [];
  for (const m of r.stdout.matchAll(/<line xMin="([-\d.]+)" yMin="([-\d.]+)" xMax="([-\d.]+)" yMax="([-\d.]+)">([\s\S]*?)<\/line>/g)) {
    const text = [...m[5]!.matchAll(/<word [^>]*>([\s\S]*?)<\/word>/g)].map((w) => unescape(w[1]!)).join(' ');
    if (!text.trim() || (wanted !== undefined && (!wanted || !plain(text).includes(wanted)))) continue;
    const [x0, y0, x1, y1] = [part(Number(m[1]), width), part(Number(m[2]), height), part(Number(m[3]), width), part(Number(m[4]), height)];
    out.push({ x: x0, y: y0, w: Math.round((x1 - x0) * 100_000) / 100_000, h: Math.round((y1 - y0) * 100_000) / 100_000, text });
  }
  return out;
}
