// The small pieces the Capital Gains panel is written with (src/web/components/CgtPanel.tsx): how many shares, on
// which day, of what, at what rate; and a sentence of the working with every one of those hidden in privacy
// mode. <PrivateText> hides amounts of money alone, and these sentences say how many shares you held and when.

import { Fragment } from 'react';
import type { CgtRateView } from '../../../shared/api';
import { formatDate } from '../../../shared/dates';
import { cn, money } from '../../lib/format';
import { figureParts } from '../../lib/privacy';
import { PrivateText, PublicFigure } from '../Private';
import { plainKey } from './kinds';

const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
/** A document by its own name, in quotes: platforms and people put days, accounts and amounts in those, in any shape, so all of it is yours. */
const FILE = String.raw`(?<=“)[^“”]+\.(?:${['csv', 'pdf', 'ofx', 'qfx', 'qif', 'xlsx?', 'txt', 'json', 'html?', 'mhtml?', 'zip', 'png', 'jpe?g', 'webp', 'heic', 'gif', 'tiff?'].flatMap((x) => [x, x.toUpperCase()]).join('|')})(?=”)`;
/** A day however it is written: 3 May 2025, 3rd May, May 3 2025, May 2025, 2025-05-03, 03/05/2025, 3.5.25. A tax year (2024/25) is no day. */
const DAY = [
  String.raw`\d{1,2}(?:st|nd|rd|th)? ${MONTH}\b(?:,? \d{4}\b)?`,
  String.raw`\b${MONTH} (?:\d{1,2}(?:st|nd|rd|th)?,? )?\d{4}\b`,
  String.raw`(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)`,
  String.raw`(?<![\d/.-])\d{1,2}(?<sep>[/.-])\d{1,2}\k<sep>(?:\d{4}|\d{2})(?![\d/]|[.-]\d)`,
].join('|');
const BEFORE = String.raw`(?<![\w£$€/.,-]|\b(?:TCGA|TMA|TR|Regulations|reg\.|regs|box|boxes) )`;
/** An amount or a number cut short: 1.5k, 20K, 2m. */
const SHORT = String.raw`${BEFORE}\d+(?:,\d{3})*(?:\.\d+)?\s?(?:k|K|m|M|bn|BN)\b`;
/** A number standing alone: not one in a code, a tax year, a percentage, a count of days, or a law or a box by its number. */
const COUNT = String.raw`${BEFORE}\d+(?:,\d{3})*(?:\.\d+)?(?![\w/%]|[.,]\d| (?:days|years)\b|-day\b)`;
/** That a list shows none of a share says as much as how many it shows. */
const NONE = String.raw`(?<=\b(?:show|had) )none\b`;
const OWN = new RegExp(`${FILE}|${DAY}|${NONE}|${SHORT}|${COUNT}`, 'g');

/** A sentence in its parts: how many shares and which days, and the words between them (amounts of money are still in those). */
export function cgtParts(text: string): { text: string; own: boolean }[] {
  const parts: { text: string; own: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(OWN)) {
    if (m.index > at) parts.push({ text: text.slice(at, m.index), own: false });
    parts.push({ text: m[0], own: true });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), own: false });
  return parts;
}

/**
 * A sentence the app wrote, of the working or an error about a record: privacy mode hides its amounts, its days, how
 * many shares and the names of your files. The law's own limits stay readable, so never for words of yours, whose
 * £5,000 is not the law's: hide all of a note. `yours`: it is about your own figures and quotes their labels, so
 * every amount in it is hidden, with its sign and its currency.
 */
export function CgtText({ children, yours = false }: { children: string | null | undefined; yours?: boolean }) {
  if (!children) return null;
  if (yours)
    return (
      <>
        {figureParts(children).map((p, i) =>
          p.figure ? (
            <span key={i} className="sensitive whitespace-nowrap tabular-nums">
              {p.text}
            </span>
          ) : (
            <CgtText key={i}>{p.text}</CgtText>
          ),
        )}
      </>
    );
  return (
    <>
      {cgtParts(children).map((p, i) =>
        p.own ? (
          <span key={i} className={cn('sensitive tabular-nums', p.text.length < 24 && 'whitespace-nowrap')}>
            {p.text}
          </span>
        ) : (
          <Fragment key={i}>
            <PrivateText rules>{p.text}</PrivateText>
          </Fragment>
        ),
      )}
    </>
  );
}

/** A number of shares or units as they are held, to the last place a platform prints. */
export const unitsText = (n: number): string => n.toLocaleString('en-GB', { maximumFractionDigits: 10 });

export function Units({ value, unit = false, className }: { value: number; unit?: boolean; className?: string }) {
  return (
    <>
      <span className={cn('sensitive whitespace-nowrap tabular-nums', className)}>{unitsText(value)}</span>
      {unit && ' units'}
    </>
  );
}

/** A day you bought, sold or held something. */
export function Day({ date, className }: { date: string; className?: string }) {
  return <span className={cn('sensitive whitespace-nowrap tabular-nums', className)}>{formatDate(date)}</span>;
}

/** What one unit cost on average, to a hundredth of a penny: pools of pence-priced funds need the places. */
export function PerUnit({ cost, units, className }: { cost: number | null; units: number; className?: string }) {
  if (cost === null || units <= 0) return <span className={cn('text-ink-3', className)}>—</span>;
  return <span className={cn('sensitive whitespace-nowrap tabular-nums', className)}>{money(cost / units, { decimals: 4 })}</span>;
}

/** The code a share goes by in the working, when that is not its name: a whole name typed for a code is kept as one. */
export const codeOf = (key: string): string | undefined => (key.startsWith('name:') || /\s/.test(key) ? undefined : plainKey(key));

/** A share by its name, with its ISIN or its other code under it. */
export function Share({ name, code }: { name: string; code?: string | undefined }) {
  return (
    <span className="block min-w-0">
      <span className="block font-medium [overflow-wrap:anywhere] text-ink">{name}</span>
      {code && code.toLowerCase() !== name.toLowerCase() && <span className="block font-mono text-xs font-normal text-ink-3">{code}</span>}
    </span>
  );
}

/** A tax rate from the tables. */
export function TaxRate({ value }: { value: number }) {
  return <PublicFigure className="whitespace-nowrap tabular-nums">{Number((value * 100).toFixed(1))}%</PublicFigure>;
}

/** What an amount in another currency was turned into pounds at (CG78310). A rate with its day says when you dealt, so both are hidden. */
export function FxRate({ fx }: { fx: CgtRateView }) {
  if (fx.source === 'pounds') return null;
  const rate = fx.rate !== undefined && <span className="sensitive tabular-nums">{Number(fx.rate.toPrecision(6))}</span>;
  if (fx.source === 'none') return <>no {fx.currency} rate for the day</>;
  if (fx.source === 'platform') return <>{fx.currency} at the platform’s own rate{rate && <> ({rate})</>}</>;
  return (
    <>
      {fx.currency} at {rate || 'a rate'} pounds
      {fx.source === 'dated' ? fx.rateDate && <>, published for <Day date={fx.rateDate} /></> : ', not a rate for that day'}
    </>
  );
}
