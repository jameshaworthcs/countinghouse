// Screenshot handling: when was it taken, and how to present it to a vision model so small text
// stays legible (long scrolling screenshots are cut into overlapping tiles).

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import exifr from 'exifr';
import sharp, { type Metadata } from 'sharp';
import { dateOf, makeDate, type ISODate } from '../../shared/dates';
import type { DateSource } from '../../shared/schema';
import { nowISO } from '../fsutil';

/**
 * The range an export's file name gives, "<date> to <date>" ("Statement for 14 March 2026 to 13 May
 * 2026.csv", "transactions_2026-04-01_to_2026-04-30.csv"): both ends read as
 * `dateFromFileName` reads one, the first no later than the second. Null when it gives no range.
 */
export function dateRangeFromFileName(name: string): { from: ISODate; to: ISODate } | null {
  const base = path.basename(name).replace(/\.[a-z0-9]{2,5}$/i, '');
  const parts = base.split(/[\s_]+to[\s_]+|\s*[–—]\s*|\s+-\s+/i);
  if (parts.length !== 2) return null;
  const from = dateFromFileName(parts[0]!);
  const to = dateFromFileName(parts[1]!);
  return from && to && from <= to ? { from, to } : null;
}

/** Dates in screenshot / photo file names from iOS, Android, macOS, Windows, GNOME and apps. */
export function dateFromFileName(name: string): ISODate | null {
  const base = path.basename(name);
  const patterns = [
    /(20\d{2})[-_.](\d{2})[-_.](\d{2})/, // 2026-09-26, 2026_09_26, 2026.09.26
    /(?:^|[^\d])(20\d{2})(\d{2})(\d{2})(?:[^\d]|$)/, // 20260926
    /(?:^|[^\d])(20\d{2})(\d{2})(\d{2})[-_ T]?\d{4,6}/, // 20260926-143012 / 20260926_143012
  ];
  const latest = dateOf(Date.now() + 86_400_000);
  for (const re of patterns) {
    const m = re.exec(base);
    if (m) {
      const d = makeDate(Number(m[1]), Number(m[2]), Number(m[3]));
      if (d && d <= latest) return d;
    }
  }
  // Dates written with the month's name: "5th_June_2024", "17th Apr 2026", "2025Sept18th", "June 3 2025".
  const words = base.toLowerCase();
  const day = '(\\d{1,2})(?:st|nd|rd|th)?';
  const sep = '[\\s_.,-]*';
  const named: [RegExp, (m: RegExpExecArray) => [string, string, string]][] = [
    [new RegExp(`(?<![\\d])${day}${sep}${MONTH}${sep}(20\\d{2})(?!\\d)`), (m) => [m[3]!, m[2]!, m[1]!]],
    [new RegExp(`(?<![\\d])(20\\d{2})${sep}${MONTH}${sep}${day}(?!\\d)`), (m) => [m[1]!, m[2]!, m[3]!]],
    [new RegExp(`${MONTH}${sep}${day}${sep}(20\\d{2})(?!\\d)`), (m) => [m[3]!, m[1]!, m[2]!]],
  ];
  for (const [re, parts] of named) {
    const m = re.exec(words);
    if (!m) continue;
    const [y, mon, d] = parts(m);
    const date = makeDate(Number(y), MONTHS.indexOf(mon.slice(0, 3)) + 1, Number(d));
    if (date && date <= latest) return date;
  }
  // Day first with separators, as ii names exports: 29-09-2026.
  const dmySep = /(?:^|[^\d])(\d{2})[-_.](\d{2})[-_.](20\d{2})(?:[^\d]|$)/.exec(base);
  if (dmySep) {
    const d = makeDate(Number(dmySep[3]), Number(dmySep[2]), Number(dmySep[1]));
    if (d && d <= latest) return d;
  }
  // Day first with no separators, as some banks name statements: 05072026 is 5 July 2026.
  const dmy = /(?:^|[^\d])(\d{2})(\d{2})(20\d{2})(?:[^\d]|$)/.exec(base);
  if (dmy) {
    const d = makeDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
    if (d && d <= latest) return d;
  }
  return null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** A month's name or abbreviation, not part of a longer word. */
const MONTH = '(?<![a-z])(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])';

export interface CaptureDate {
  date: ISODate;
  source: DateSource;
  /** When it was taken, to the second (local time with offset), when the source gives a time. */
  at?: string;
}

/** A time printed after the date in a screenshot's file name: "… at 14.30.12", "20260926-143012". */
const NAME_TIME = /(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?: at |[ _T-])(\d{2})[.:-]?(\d{2})[.:-]?(\d{2})(?!\d{3,})/;

function timeFromFileName(name: string, date: ISODate): string | undefined {
  const m = NAME_TIME.exec(path.basename(name));
  if (!m || makeDate(Number(m[1]), Number(m[2]), Number(m[3])) !== date) return undefined;
  const [h, min, sec] = [Number(m[4]), Number(m[5]), Number(m[6])];
  if (h > 23 || min > 59 || sec > 59) return undefined;
  // Phones and desktops name screenshots in local time.
  return nowISO(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), h, min, sec));
}

/** Best-known capture date: embedded metadata, then file name, then the file's modified time. */
export async function captureDate(bytes: Buffer, fileName: string, lastModified?: string): Promise<CaptureDate | null> {
  try {
    const meta = (await exifr.parse(bytes, {
      pick: ['DateTimeOriginal', 'CreateDate', 'DateCreated', 'ModifyDate'],
      xmp: true,
      tiff: true,
      exif: true,
    })) as Record<string, unknown> | undefined;
    const v = meta?.DateTimeOriginal ?? meta?.CreateDate ?? meta?.DateCreated ?? meta?.ModifyDate;
    // exifr reads EXIF's zone-less time as this machine's local time, which is the phone's (UK).
    if (v instanceof Date && !Number.isNaN(v.getTime())) return { date: dateOf(v), source: 'exif', at: nowISO(v) };
    if (typeof v === 'string') {
      const m = /(\d{4})[:-](\d{2})[:-](\d{2})/.exec(v);
      const d = m ? makeDate(Number(m[1]), Number(m[2]), Number(m[3])) : null;
      if (d) return { date: d, source: 'exif' };
    }
  } catch {
    // No or unreadable metadata.
  }
  const fromName = dateFromFileName(fileName);
  if (fromName) {
    const at = timeFromFileName(fileName, fromName);
    return { date: fromName, source: 'filename', ...(at ? { at } : {}) };
  }
  if (lastModified) {
    const t = Date.parse(lastModified);
    if (!Number.isNaN(t)) return { date: dateOf(t), source: 'file-modified', at: nowISO(new Date(t)) };
  }
  return null;
}

export interface ImageInfo {
  /** Pixels, upright. Screenshots from one phone share a width. */
  width: number;
  height: number;
  /** Make and model from the metadata, when the device wrote them (screenshots often do not). */
  device?: string;
}

/** The image's size and the device that made it, as evidence that screenshots came from one phone. */
export async function imageInfo(bytes: Buffer): Promise<ImageInfo | null> {
  let meta: Metadata;
  try {
    meta = await sharp(bytes, { failOn: 'none', limitInputPixels: 200_000_000 }).metadata();
  } catch {
    return null;
  }
  const width = meta.autoOrient?.width ?? meta.width;
  const height = meta.autoOrient?.height ?? meta.height;
  if (!width || !height) return null;
  let device: string | undefined;
  try {
    const exif = (await exifr.parse(bytes, { pick: ['Make', 'Model'], tiff: true })) as { Make?: unknown; Model?: unknown } | undefined;
    const parts = [exif?.Make, exif?.Model].filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
    if (parts.length) device = parts.join(' ').slice(0, 80);
  } catch {
    // No metadata.
  }
  return { width, height, ...(device ? { device } : {}) };
}

export interface PreparedImages {
  files: string[];
  tiled: boolean;
  width: number;
  height: number;
}

/** Is a screenshot this tall read in overlapping parts (`prepareImage`)? */
export const readInParts = (size: { width: number; height: number }) => size.height / size.width > 2.4;

/**
 * Write model-ready PNGs into `outDir`. Tall screenshots (height > 2.4 × width) are split into
 * overlapping tiles about 1.6 × width tall, so text is not shrunk into illegibility.
 */
export async function prepareImage(bytes: Buffer, outDir: string, baseName = 'page'): Promise<PreparedImages> {
  await mkdir(outDir, { recursive: true });
  let image = sharp(bytes, { failOn: 'none', limitInputPixels: 200_000_000 }).rotate();
  let meta: Metadata;
  try {
    meta = await image.metadata();
  } catch (err) {
    throw new Error(`Could not read this image (${(err as Error).message}). HEIC photos need converting to JPEG or PNG first.`);
  }
  let width = meta.autoOrient?.width ?? meta.width ?? 0;
  let height = meta.autoOrient?.height ?? meta.height ?? 0;
  if (!width || !height) throw new Error('Image has no dimensions');
  // Very wide/large images: cap the long edge at 4000px first.
  if (Math.max(width, height) > 4000 && height / width <= 2.4) {
    const buf = await image.resize({ width: 4000, height: 4000, fit: 'inside' }).png().toBuffer();
    image = sharp(buf);
    const m2 = await image.metadata();
    width = m2.width ?? width;
    height = m2.height ?? height;
  }
  const normalised = await image.png().toBuffer();
  if (!readInParts({ width, height })) {
    const file = path.join(outDir, `${baseName}-1.png`);
    await writeFile(file, normalised);
    return { files: [file], tiled: false, width, height };
  }
  const tileHeight = Math.round(width * 1.6);
  const overlap = Math.round(tileHeight * 0.12);
  const files: string[] = [];
  for (let top = 0, i = 1; top < height; top += tileHeight - overlap, i++) {
    const h = Math.min(tileHeight, height - top);
    if (h < overlap && i > 1) break;
    const file = path.join(outDir, `${baseName}-${i}.png`);
    await sharp(normalised).extract({ left: 0, top, width, height: h }).png().toFile(file);
    files.push(file);
    if (top + h >= height) break;
  }
  return { files, tiled: files.length > 1, width, height };
}
