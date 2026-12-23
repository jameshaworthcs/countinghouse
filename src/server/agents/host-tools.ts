// The app's own tools for a job that reads the owner's data (docs/AGENTS.md §7, "The app's own tools"):
// what the claude CLI does with Read, Grep and Glob, for a provider that has no tools
// (models/tool-loop.ts). Three, read-only, over the files the job's `prepare` wrote and no others:
//   list_files()       the files, and what each holds;
//   read_section(path) a part of digest.json by its place, whole or cut to size;
//   search_payments(…) the payments of transactions.jsonl that match, a few at a time.
//
// A file is opened only when the job declared it, by its plain name, and only when it is really there:
// a name with a path in it, a link of either kind (wherever it leads) or anything but an ordinary file
// is refused.

import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isISODate } from '../../shared/dates';
import { formatMoney, toMinor } from '../../shared/money';
import { HostToolError, type HostTool } from '../models/tool-loop';
import { lookUp, parsePath } from './digest-path';

export const DIGEST_FILE = 'digest.json';
export const PAYMENTS_FILE = 'transactions.jsonl';

/** Larger than any file a job writes for itself: more is not read. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/**
 * Read one of the files a job declared, from its scratch directory and nowhere else. The name is
 * checked first (declared, plain, no path in it), then the file on disk: its real place must be that
 * name in the directory's real place, so a link is refused even when it leads back inside, and it is
 * opened without following one, so nothing swapped in between is read.
 */
export async function readDeclared(scratch: string, declared: readonly string[], name: string): Promise<string> {
  const no = (why: string) => new HostToolError(`${JSON.stringify(name.slice(0, 80))} cannot be read: ${why}. The files are ${declared.join(', ') || 'none'}.`);
  if (!name || name.includes('\0')) throw no('that is not a file name');
  if (path.isAbsolute(name) || /[\\/]/.test(name) || name === '.' || name === '..') throw no('a file is named on its own, without a path');
  if (!declared.includes(name)) throw no('it is not one of this job’s files');
  const root = await realpath(scratch);
  const wanted = path.join(root, name);
  const real = await realpath(wanted).catch(() => null);
  if (real === null) throw no('it is not there');
  if (real !== wanted) throw no('it is a link, not a file of this job’s');
  let file: FileHandle | undefined;
  try {
    file = await open(wanted, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
    if (!file) throw no('it could not be opened');
    const at = await file.stat();
    if (!at.isFile() || at.nlink > 1 || at.size > MAX_FILE_BYTES) throw no('it is not a file of this job’s');
    return await file.readFile('utf8');
  } finally {
    await file?.close();
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sizeOf = (v: unknown) => JSON.stringify(v ?? null).length;

/** What is in a part too long to give whole: each field with its size, small values as they are. */
function outline(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      const size = sizeOf(v);
      if (size <= 60) return [k, v];
      return [k, Array.isArray(v) ? `a list of ${v.length} (${size} characters)` : isRecord(v) ? `${Object.keys(v).slice(0, 12).join(', ')}${Object.keys(v).length > 12 ? '…' : ''} (${size} characters)` : `text of ${size} characters`];
    }),
  );
}

const ReadArgs = z.object({ path: z.string().max(400).nullish() });

const SearchArgs = z.object({
  text: z.string().max(200).nullish(),
  from: z.string().nullish(),
  to: z.string().nullish(),
  min: z.number().nullish(),
  max: z.number().nullish(),
  accountId: z.string().max(80).nullish(),
  category: z.string().max(80).nullish(),
  limit: z.number().int().nullish(),
});

const ROWS_DEFAULT = 30;
const ROWS_MAX = 100;

interface PaymentRow {
  id: string;
  date: string;
  account: string;
  amount: number;
  category: string | null;
  [k: string]: unknown;
}

const WORDS_IN = ['description', 'payee', 'person', 'note', 'category'] as const;

/** The tools for one job's run: `files` are the ones its `prepare` writes, the only ones they can see. */
export function jobHostTools(scratch: string, files: readonly string[]): HostTool[] {
  const read = (name: string) => readDeclared(scratch, files, name);
  const tools: HostTool[] = [
    {
      name: 'list_files',
      description: 'list_files(): the files there are to read, what each holds, and the parts of digest.json with their sizes.',
      argsSchema: { type: 'object', additionalProperties: false, required: [], properties: {} },
      run: async (_args, ctx) => {
        const out: Record<string, unknown>[] = [];
        for (const name of files) {
          const text = await read(name);
          if (name === DIGEST_FILE) out.push({ file: name, holds: 'the app’s own computed figures: read a part with read_section', parts: outline(JSON.parse(text) as Record<string, unknown>) });
          else out.push({ file: name, holds: 'payments, one a line: search them with search_payments', payments: text.split('\n').filter((l) => l.trim()).length });
        }
        ctx.describe({ summary: `${files.length} file${files.length === 1 ? '' : 's'}` });
        return { files: out };
      },
    },
  ];
  if (files.includes(DIGEST_FILE)) {
    tools.push({
      name: 'read_section',
      description:
        'read_section(path): a part of digest.json by its place: "focus.spending", "focus.categories.top[groceries]" (an entry of a list goes by its id, month or name in square brackets, or its number), "history[2026-01].spending". Without a path, what the digest’s parts are. A part too long to give whole comes back as what is in it, or a list with its last entries left out: read a smaller part.',
      argsSchema: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string' } } },
      run: async (raw, ctx) => {
        const args = ReadArgs.parse(raw);
        const digest: unknown = JSON.parse(await read(DIGEST_FILE));
        const at = (args.path ?? '').trim();
        const steps = parsePath(at);
        if (!steps) throw new HostToolError(`${JSON.stringify(at.slice(0, 120))} is not a place in the digest: write one like "focus.spending.total".`);
        const found = lookUp(digest, at);
        if (!found.length) {
          // Say how far it got, and what is there.
          let last: unknown = digest;
          let reached = '';
          for (let i = 1; i <= steps.length; i++) {
            const part = steps.slice(0, i).map((s) => ('key' in s ? `.${s.key}` : `[${s.entry}]`)).join('').replace(/^\./, '');
            const f = lookUp(digest, part);
            if (!f.length) break;
            last = f[0]!.value;
            reached = part;
          }
          const there = isRecord(last) ? `has ${Object.keys(last).slice(0, 40).join(', ')}` : Array.isArray(last) ? `is a list of ${last.length}: name an entry in square brackets` : 'is a single value';
          throw new HostToolError(`Nothing at ${JSON.stringify(at.slice(0, 120))}: ${reached ? `"${reached}"` : 'the digest'} ${there}.`);
        }
        ctx.describe({ summary: at ? `Read ${at}` : 'Read what the digest holds' });
        const whole = found.length === 1 ? { path: found[0]!.path, value: found[0]!.value } : { found: found.map((f) => ({ path: f.path, value: f.value })) };
        const value = found[0]!.value;
        // A list is cut by its last entries (the loop's `fitResult`); an object says what it holds.
        if (sizeOf(whole) > ctx.maxChars && found.length === 1 && isRecord(value)) return { path: found[0]!.path, tooLong: `${sizeOf(value)} characters: read one of its parts`, holds: outline(value) };
        return whole;
      },
    });
  }
  if (files.includes(PAYMENTS_FILE)) {
    tools.push({
      name: 'search_payments',
      description:
        'search_payments(text?, from?, to?, min?, max?, accountId?, category?, limit?): the payments on every account that match everything given, newest first: how many, and up to limit of them (default 30, at most 100), each with its id. text: every word must be in the description, payee, person, note or category. from and to are dates (YYYY-MM-DD). min and max are amounts in pounds, in or out. It gives no totals: a payee’s are in payeesYear, a category’s in focus.categories.',
      argsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'from', 'to', 'min', 'max', 'accountId', 'category', 'limit'],
        properties: { text: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, min: { type: 'number' }, max: { type: 'number' }, accountId: { type: 'string' }, category: { type: 'string' }, limit: { type: 'integer' } },
      },
      run: async (raw, ctx) => {
        const args = SearchArgs.parse(raw);
        const day = (v: string | null | undefined, name: string) => {
          if (!v) return undefined;
          if (!isISODate(v)) throw new HostToolError(`${name} must be a date, YYYY-MM-DD (it was "${String(v).slice(0, 40)}").`);
          return v;
        };
        const from = day(args.from, 'from');
        const to = day(args.to, 'to');
        if (from && to && from > to) throw new HostToolError(`from (${from}) is after to (${to}).`);
        const words = (args.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const min = args.min === null || args.min === undefined ? undefined : Math.abs(toMinor(args.min));
        const max = args.max === null || args.max === undefined ? undefined : Math.abs(toMinor(args.max));
        const rows = (await read(PAYMENTS_FILE))
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l) as PaymentRow)
          .filter((t) => {
            if ((from && t.date < from) || (to && t.date > to)) return false;
            if (args.accountId && t.account !== args.accountId) return false;
            if (args.category && (t.category ?? 'uncategorised') !== args.category) return false;
            const size = Math.abs(toMinor(t.amount));
            if ((min !== undefined && size < min) || (max !== undefined && size > max)) return false;
            if (!words.length) return true;
            const said = WORDS_IN.map((k) => (typeof t[k] === 'string' ? t[k].toLowerCase() : '')).join(' ');
            return words.every((w) => said.includes(w));
          })
          .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
        const listed = rows.slice(0, Math.min(Math.max(args.limit ?? ROWS_DEFAULT, 1), ROWS_MAX));
        ctx.describe({ summary: `${rows.length} payment${rows.length === 1 ? '' : 's'} found${rows.length === 1 ? `, ${formatMoney(rows[0]!.amount)}` : ''}` });
        return { count: rows.length, listed: listed.length, payments: listed };
      },
    });
  }
  return tools;
}
