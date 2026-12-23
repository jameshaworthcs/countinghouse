// A PDF's pages as pictures, and where the words on them are (docs/INGESTION.md, "A PDF's pages").
// All data here is invented.

import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { hashPassword } from '../src/server/auth';
import { loadConfig } from '../src/server/config';
import { pageLines, pdfInfo, renderPage } from '../src/server/ingest/pdf-pages';
import type { ImportPageLinesResponse, ImportPagesResponse } from '../src/shared/api';
import { ExtractionSchema, type ImportRecord } from '../src/shared/schema';
import { placedPdf, type PdfText } from './pdf';

const hasPoppler = (() => {
  try {
    for (const bin of ['pdfinfo', 'pdftoppm', 'pdftotext']) execFileSync(bin, ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const PAGES: PdfText[][] = [[{ x: 100, y: 100, text: 'Example Bank statement', size: 20 }], [{ x: 200, y: 300, text: '03 Sep SHOP & CO £1,234.56', size: 20 }]];

describe.skipIf(!hasPoppler)('a PDF’s pages', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-pdf-pages-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const file = async (bytes: Buffer) => {
    const p = path.join(dir, 'x.pdf');
    await writeFile(p, bytes);
    return p;
  };
  /** Where a page's dark pixels are, as fractions of it. */
  const ink = async (png: Buffer) => {
    const { data, info } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
    let [x0, y0, x1, y1] = [info.width, info.height, 0, 0];
    for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) if (data[y * info.width + x]! < 128) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
    return { x0: x0 / info.width, y0: y0 / info.height, x1: x1 / info.width, y1: y1 / info.height };
  };

  it('of a file that is gone are not found, not a fault of the PDF or of this machine', async () => {
    const gone = { status: 404, message: 'Document not available' };
    const kept = path.join(dir, 'pictures');
    // Moved, and moved with the folder it was in: a program run there is "not found" itself.
    for (const at of [path.join(dir, 'moved.pdf'), path.join(dir, 'moved', 'x.pdf')]) {
      await expect(pdfInfo(at)).rejects.toMatchObject(gone);
      await expect(renderPage(at, 1, kept)).rejects.toMatchObject(gone);
      await expect(pageLines(at, 1)).rejects.toMatchObject(gone);
    }
    // One that is there and cannot be opened is still said to be damaged.
    await expect(pdfInfo(await file(Buffer.from('%PDF-1.4 nothing')))).rejects.toMatchObject({ status: 422 });
  });

  it('whose pictures go while they are drawn are drawn, or not found', async () => {
    const pdf = await file(placedPdf(Array.from({ length: 6 }, () => PAGES[0]!)));
    const kept = path.join(dir, 'pictures');
    const drawn = Promise.allSettled([1, 2, 3, 4, 5, 6].map((n) => renderPage(pdf, n, kept)));
    let done = false;
    void drawn.then(() => (done = true));
    while (!done) {
      await rm(kept, { recursive: true, force: true, maxRetries: 5 });
      await new Promise((next) => setTimeout(next, 2));
    }
    for (const r of await drawn) if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 404, message: 'Document not available' });
  });

  it.each([0, 90, 180, 270])('turned by %i°: the words are where the picture shows them', async (rotate) => {
    const pdf = await file(placedPdf(PAGES, { rotate }));
    const upright = rotate % 180 === 0;
    expect(await pdfInfo(pdf)).toEqual({ pageCount: 2, pages: Array(2).fill(upright ? { width: 842, height: 595 } : { width: 595, height: 842 }) });
    const png = await renderPage(pdf, 2, path.join(dir, 'pictures'));
    const meta = await sharp(png).metadata();
    expect([meta.format, meta.width > meta.height]).toEqual(['png', upright]);
    const at = await ink(png);
    const [line] = await pageLines(pdf, 2);
    expect(line!.text).toBe('03 Sep SHOP & CO £1,234.56');
    // The box holds the ink, and is not much bigger.
    for (const [box, seen] of [[line!.x, at.x0], [line!.y, at.y0], [line!.x + line!.w, at.x1], [line!.y + line!.h, at.y1]]) expect(Math.abs(box! - seen!)).toBeLessThan(0.02);
  });

  it('finds the line an amount is on, however it is typed', async () => {
    const pdf = await file(placedPdf(PAGES));
    for (const q of ['1234.56', '£1,234.56', 'shop & co']) expect(await pageLines(pdf, 2, q)).toHaveLength(1);
    for (const q of ['99.99', '', ' £ ']) expect(await pageLines(pdf, 2, q)).toEqual([]);
  });

  it('a picture is drawn once, kept, and never bigger than a screen can use', async () => {
    const pictures = path.join(dir, 'pictures');
    const pdf = await file(placedPdf(PAGES));
    const both = await Promise.all([renderPage(pdf, 1, pictures), renderPage(pdf, 1, pictures)]);
    expect(both[0].equals(both[1])).toBe(true);
    expect(await readdir(pictures)).toEqual(['page-1.png']);
    await writeFile(path.join(pictures, 'page-1.png'), 'kept');
    expect((await renderPage(pdf, 1, pictures)).toString()).toBe('kept');
    const huge = await file(Buffer.from(placedPdf([PAGES[0]!]).toString('latin1').replace('[0 0 842 595]', '[0 0 9999 595]'), 'latin1'));
    expect((await sharp(await renderPage(huge, 1, path.join(dir, 'huge'))).metadata()).width).toBe(4000);
  });

  it('one that cannot be opened says so', async () => {
    await expect(pdfInfo(await file(Buffer.from('%PDF-1.4\nnot really')))).rejects.toMatchObject({ status: 422 });
  });

  describe('asked for by an import’s id', () => {
    const HOST = 'finance.example.test';
    const id = 'imp_20260920_120000_0001';
    let app: App;
    let cookie: string;
    const work = () => path.join(dir, 'work');
    const req = (p: string, init: RequestInit = {}, headers: Record<string, string> = { cookie }) => Promise.resolve(app.app.request(`http://${HOST}/api${p}`, { ...init, headers: { host: HOST, 'x-finance-csrf': '1', ...headers } }));
    const put = async (importId: string, fileName: string, mediaType: string, bytes: Buffer, n: string) => {
      const at = '2026-09-20T12:00:00+01:00';
      const record: ImportRecord = { id: importId, status: 'review', createdAt: at, updatedAt: at, origin: 'upload', document: { id: `doc_${n.repeat(16)}`, sha256: n.repeat(64), fileName, mediaType, size: bytes.length }, extraction: { engine: 'claude-cli', warnings: [], raw: ExtractionSchema.parse({ documentType: 'other', nothingToRecord: 'A page.' }) } };
      await app.ctx.imports.work.saveFile(record.document, bytes);
      await app.ctx.imports.work.saveRecord(record);
      return record;
    };
    beforeEach(async () => {
      const env = { FINANCE_USERNAME: 'jo', FINANCE_PASSWORD_HASH: await hashPassword('correct horse'), FINANCE_SESSION_SECRET: 'x'.repeat(40) };
      const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: work(), FINANCE_WATCH: '0', FINANCE_ALLOWED_HOSTS: HOST, ...env });
      config.webDist = path.join(dir, 'no-web');
      app = await createApp(config, { version: 'test', env, inbox: false, pauseJobs: true });
      await put(id, 'statement.pdf', 'application/pdf', placedPdf(PAGES), 'a');
      await put('imp_20260920_120000_0002', 'export.csv', 'text/csv', Buffer.from('Date,Amount\n'), 'b');
      await app.ctx.imports.init();
      await app.ctx.imports.refreshDraft(id);
      const res = await req('/auth/login', { method: 'POST', body: JSON.stringify({ username: 'jo', password: 'correct horse' }) }, { 'content-type': 'application/json' });
      cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    });
    afterEach(async () => {
      await app.close();
    });
    const pictures = () => readdir(path.join(work(), 'pages', id)).catch(() => []);

    it('gives how many there are, each as a picture, and the words on it', async () => {
      const pages = await req(`/imports/${id}/pages`);
      expect([pages.status, (await pages.json()) as ImportPagesResponse]).toEqual([200, { pageCount: 2, pages: [{ width: 842, height: 595 }, { width: 842, height: 595 }] }]);
      const page = await req(`/imports/${id}/pages/2`);
      // As for every answer under /api (security.ts): no browser keeps a document's page.
      expect([page.status, page.headers.get('content-type'), page.headers.get('cache-control')]).toEqual([200, 'image/png', 'no-store']);
      expect((await sharp(Buffer.from(await page.arrayBuffer())).metadata()).width).toBe(1755);
      const lines = (await (await req(`/imports/${id}/pages/2/lines?q=1234.56`)).json()) as ImportPageLinesResponse;
      expect(lines).toMatchObject({ page: 2, lines: [{ text: '03 Sep SHOP & CO £1,234.56' }] });
    });

    it('refuses a page there is not, a document that is no PDF, and anything that is not an id', async () => {
      const status = async (p: string) => (await req(p)).status;
      for (const page of ['0', '-1', 'x', '1.5', '01', '99999999']) expect([page, await status(`/imports/${id}/pages/${page}`)]).toEqual([page, 400]);
      expect(await status(`/imports/${id}/pages/3`)).toBe(404);
      expect(await status(`/imports/${id}/pages/3/lines`)).toBe(404);
      expect(await status(`/imports/${id}/pages/1/lines?q=${'x'.repeat(201)}`)).toBe(400);
      expect(await status('/imports/imp_20260920_120000_0002/pages')).toBe(404);
      expect(await status('/imports/imp_20260920_120000_9999/pages')).toBe(404);
      for (const odd of ['..%2F..%2Fdata', '%2e%2e', 'imp_x%2F..%2F..']) expect(await status(`/imports/${odd}/pages/1`)).toBe(404);
      expect((await req(`/imports/${id}/pages/1`, {}, {})).status).toBe(401);
      expect(await pictures()).toEqual([]);
    });

    it('a token that can only read may, and nothing is written but the picture kept for it', async () => {
      const { token } = await app.ctx.tokens.create({ name: 'reader', scopes: [], days: 1 });
      const data = async () => (await readdir(path.join(dir, 'data'), { recursive: true })).sort();
      const before = await data();
      for (const p of ['pages', 'pages/1', 'pages/1/lines']) expect((await req(`/imports/${id}/${p}`, {}, { authorization: `Bearer ${token}` })).status).toBe(200);
      expect(await data()).toEqual(before);
      expect(await pictures()).toEqual(['page-1.png']);
    });

    it('its pictures go when it does; a committed one’s are drawn as they are asked for, and not kept', async () => {
      expect((await req(`/imports/${id}/pages/1`)).status).toBe(200);
      expect((await req(`/imports/${id}/dismiss`, { method: 'POST' })).status).toBe(200);
      expect(await readdir(path.join(work(), 'pages'))).toEqual([]);
      const again = await req(`/imports/${id}/pages/1`);
      expect([again.status, again.headers.get('content-type')]).toEqual([200, 'image/png']);
      expect(await readdir(path.join(work(), 'pages'))).toEqual([]);
    });

    it('and when it is discarded, or the app starts again', async () => {
      expect((await req(`/imports/${id}/pages/1`)).status).toBe(200);
      await app.ctx.imports.work.init();
      expect(await pictures()).toEqual([]);
      expect((await req(`/imports/${id}/pages/1`)).status).toBe(200);
      expect((await req(`/imports/${id}`, { method: 'DELETE' })).status).toBe(200);
      expect(await readdir(path.join(work(), 'pages'))).toEqual([]);
      expect((await readFile(path.join(work(), 'pages', id, 'page-1.png')).catch(() => null))).toBeNull();
    });
  });
});
