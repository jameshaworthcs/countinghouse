// A row from a CSV or an OFX file, with its day and time in the UK's. Since csv-10 and ofx-8 a stamp that says its
// zone ("2026-07-01T23:30:00Z", "20260701233000[0:GMT]") is dated by the UK day it fell on (./csv.ts,
// ./ofx.ts). A row recorded before that has the day the stamp printed, and a row is not moved by itself: so
// wherever rows are compared, both are read this way, from the stamp kept in `raw`, and a file imported
// again is not recorded twice.

import { parseFlexibleDate, ukDateTimeOfUtc, zonedDateTime, type ZonedDateTime } from '../../shared/dates';

interface Stamped {
  date: string;
  /** HH:MM[:SS], of `date`. */
  time?: string | null | undefined;
  raw?: Readonly<Record<string, unknown>> | null | undefined;
}

/** What nearly every cell is not: a time of day, with a date before it. */
const HAS_CLOCK = /\d,?[T\s]\s*\d{1,2}:\d{2}|^\s*\d{12,14}(?:\.\d+)?\s*\[/i;
/** The days an OFX transaction gives: the one it was posted on dates it, else the one it was made on (./ofx.ts). */
const OFX_DAYS = ['DTPOSTED', 'DTUSER'];
/** Trading 212's times are UTC's, in "Time (UTC)" and in the older layout's "Time", which does not say so. */
const T212_TIME = /^time( \(utc\))?$/i;
const PLAIN_STAMP = /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?$/;
const ORDERS = ['DMY', 'MDY'] as const;

const minute = (time: string) => time.slice(0, 5);

/** `utc`: from a column known to print UTC's, where a midnight is a time. Elsewhere it stands for a date alone as often as not. */
type Stamp = ZonedDateTime & { utc: boolean };

/** What a cell's stamp says, when it says the zone or its export is known to print UTC's. A date in numbers can be read two ways round. */
function stampsIn(cell: string, utc: boolean): Stamp[] {
  const plain = utc ? PLAIN_STAMP.exec(cell.trim()) : null;
  if (plain) {
    const uk = ukDateTimeOfUtc(cell);
    return uk ? [{ printed: { date: plain[1]!, time: plain[2]! }, uk, utc }] : [];
  }
  return ORDERS.flatMap((order) => {
    const at = zonedDateTime(cell, order);
    return at ? [{ ...at, utc }] : [];
  });
}

/**
 * The row on the UK's day and time. It is left as it is unless its date or time is the one its stamp
 * printed, no other column gives its date outright, and its stamps agree on the UK's.
 * `known`: its time is the UK's for certain.
 */
export function inUkTime<T extends Stamped>(row: T): { row: T; known: boolean } {
  const ofxDay = OFX_DAYS.find((k) => typeof row.raw?.[k] === 'string');
  // An OFX row's other days are not the one it was dated by, and are no sign that its stamps disagree.
  const cells = Object.entries(row.raw ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string' && (!ofxDay || e[0] === ofxDay));
  const trading212 = cells.some(([k]) => /^action$/i.test(k.trim())) && cells.some(([k]) => /^(total|ticker)$/i.test(k.trim()));
  const read = cells.map(([k, v]) => ({ cell: v, stamps: HAS_CLOCK.test(v) ? stampsIn(v, T212_TIME.test(k.trim()) && (trading212 || /utc/i.test(k))) : [] }));
  const stamps = read.flatMap((r) => r.stamps);
  if (!stamps.length) return { row, known: false };
  const time = row.time ? minute(row.time) : undefined;
  const saysNothing = (s: Stamp) => !time || (time === '00:00' && !s.utc);
  const already = stamps.filter((s) => s.uk.date === row.date && (saysNothing(s) || time === minute(s.uk.time)));
  if (already.length) return { row, known: already.some((s) => time === minute(s.uk.time)) };
  // A correction can have moved the day and left the time as it was printed.
  const printed = stamps.filter((s) => (s.printed.date === row.date || s.uk.date === row.date) && (saysNothing(s) || time === minute(s.printed.time)));
  const [first] = printed;
  if (!first || printed.some((s) => s.uk.date !== first.uk.date || minute(s.uk.time) !== minute(first.uk.time))) return { row, known: false };
  // A column with no zone, with a time or without, that gives the day outright.
  if (read.some((r) => !r.stamps.length && ORDERS.some((order) => parseFlexibleDate(r.cell, order) === row.date))) return { row, known: false };
  const timed = time === minute(first.printed.time);
  return { row: { ...row, date: first.uk.date, ...(timed ? { time: first.uk.time } : {}) }, known: timed };
}
