// Child Benefit received in a tax year (docs/FORMULAS.md §11, "Child Benefit received"): what documents
// say of the days they cover, and the payments in your accounts on every other day. Self Assessment
// prep, the return (TR 5 box CB1) and the exchange rates they rest on all take it from here.

import { fromMinor, toMinor } from '../../shared/money';
import type { Figure, Transaction } from '../../shared/schema';
import type { TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { sumFiguresGbp, sumGbp } from './fx';
import { figureInYear } from './sources';

export interface ChildBenefit {
  amount: number;
  /** The figures that count, and those another figure for the same days replaces. */
  figures: Figure[];
  replaced: Figure[];
  /** The payments on days no figure covers. */
  rows: Transaction[];
  /** Two figures that count cover some of the same days, neither all of the other's. */
  overlap: boolean;
}

/** What one document (or one figure of your own) says of one stretch of days. */
interface Statement {
  from: string;
  to: string;
  /** Its figures without those it revises; `printed` has them all. */
  figures: Figure[];
  printed: Figure[];
  /** Those of its figures that are for all the children, so hold the others beside them. */
  totals: Set<Figure>;
  yours: boolean;
  /** The day each figure is given: its own, else (when it has none) as `daysGiven` says. */
  given: Map<Figure, string>;
  added: string;
  order: number;
}

/** The figures that count for one stretch of days. */
type Stretch = Pick<Statement, 'from' | 'to' | 'figures'>;

const REVISED = /\b(?:revis|amend|correct)\w*/gi;
const isRevised = (f: Figure) => f.label.search(REVISED) >= 0;
/** Words a label can have without saying which child it is for. */
const PLAIN = new Set('child children childs benefit benefits hmrc the a an and for of from to in on at by as your you amount amounts figure figures payment payments paid payable received due total totals overall both all year years yearly annual annually tax period award awarded entitlement statement notice original originally previous previously old new updated latest grand combined'.split(' '));
const SAME_WORD: Record<string, string> = { '1st': 'first', one: 'first', '1': 'first', '2nd': 'second', two: 'second', '2': 'second', '3rd': 'third', three: 'third', '3': 'third' };
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DAY = '\\d{1,2}(?:st|nd|rd|th)?';
/** Days and years as a label gives them. A full date goes first: "2026-05-02" starts as "2026-05" does. A month alone may be a name. */
const DATES = new RegExp(
  [
    String.raw`\b\d{4}([/.-])\d{1,2}\1\d{1,2}\b`,
    String.raw`\b\d{4}\s*(?:[/–-]|to)\s*\d{2,4}\b`,
    String.raw`\b${DAY}\s+${MONTH}\b(?:,?\s+\d{4}\b)?`,
    String.raw`\b${MONTH}\s+${DAY}\b(?:,?\s+\d{4}\b)?`,
    String.raw`\b${MONTH}\s+\d{4}\b`,
    String.raw`\b\d{1,2}([/.-])\d{1,2}\2\d{2,4}\b`,
    String.raw`\b\d{1,2}/\d{1,2}\b`,
    String.raw`\b20\d{2}\b`,
  ].join('|'),
  'g',
);
/** How many children a label is for, which names none of them ("Total for 2 children"). */
const HOW_MANY = /\b(?:\d+|two|three|four|five|six)\s+children\b/g;
/** Amounts that can be nothing else (£2074.80, 1,300, 2025.50). They go before days: "2074" alone reads as a year. */
const AMOUNTS = new RegExp(
  [
    String.raw`£\s*\d[\d,]*(?:\.\d+)?(?!\d|(?:st|nd|rd|th)\b)`,
    String.raw`(?<![\d.,])(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d{2}|\d+\.\d+(?=\s*(?:gbp|pounds?)\b))(?![\d,]*\d|\.\d)`,
  ]
    .map((amount) => String.raw`${amount}(?:\s*(?:pounds?\s+)?sterling\b)?`)
    .join('|'),
  'g',
);
/**
 * What is left of money once days and counts of children are gone: whole amounts beside a currency, and
 * its wording. One or two digits are a child's number ("Child 1 GBP"), and "Sterling" alone may be a name.
 */
const MONEY = new RegExp(
  [
    String.raw`\bgbp\s*\d{3,}\b`,
    String.raw`\b\d{3,}\s*(?:gbp(?!\s*\d)|(?:pounds?\s+)?sterling|pounds?)\b`,
    String.raw`\b(?:in\s+(?:pounds?\s+)?sterling|pounds?(?:\s+sterling)?)\b`,
    String.raw`(?<=\d)gbp\b`,
  ].join('|'),
  'g',
);
/** The words of a label that say which child it is for ("First child, revised": first). None when it is for no child by name. */
const childIn = (f: Figure): string[] =>
  (
    f.label
      .toLowerCase()
      .replace(REVISED, ' ')
      .replace(AMOUNTS, ' ')
      .replace(DATES, ' ')
      .replace(HOW_MANY, ' ')
      .replace(MONEY, ' ')
      .replace(/['’]s\b/g, '')
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
    .filter((w) => !PLAIN.has(w) && w !== f.currency.toLowerCase())
    .map((w) => SAME_WORD[w] ?? w);
/** Are two labels for one child: the same words, or all of one's among the other's ("Sam", "Sam Example")? */
const sameChild = (a: Figure, b: Figure) => {
  const [x, y] = [childIn(a), childIn(b)];
  if (!x.length || !y.length) return x.length === y.length;
  return x.every((w) => y.includes(w)) || y.every((w) => x.includes(w));
};
const named = (f: Figure) => childIn(f).length > 0;
const forAll = (f: Figure) => !named(f) && /\b(?:total|overall|both|all)\b/i.test(f.label);

const minorOf = (list: Figure[]) => list.reduce((x, f) => x + toMinor(f.amount), 0);

/** A document's revisions, oldest first: by date when each has one, else as it lists them. */
const inTurn = (revised: Figure[]) => (revised.every((f) => f.date) ? [...revised].sort((a, b) => a.date!.localeCompare(b.date!)) : revised);

/** The day each of a document's figures is given: its own date, else the earliest the document gives, else the day it was recorded. */
const daysGiven = (figures: Figure[]) => {
  const [earliest = figures[0]!.createdAt.slice(0, 10)] = figures.flatMap((f) => (f.date ? [f.date] : [])).sort();
  return new Map(figures.map((f) => [f, f.date ?? earliest]));
};

/**
 * One document's figures for the same days without those it revises. Each revised one, in turn, stands
 * for the one it replaces (the first figure, or an earlier revision of it), never for another child's.
 * It is given no earlier than what it replaces, whatever date it has. A total leaves the children's
 * figures beside it, for `countedOf` to choose between them.
 */
function revisedIn(figures: Figure[], given: Map<Figure, string>): Pick<Statement, 'figures' | 'totals'> {
  let left = figures.filter((f) => !isRevised(f));
  // A total says it is one, or is what the children's figures come to.
  const totals = new Set(figures.filter(forAll));
  const addTotals = () => {
    const children = left.filter(named);
    for (const f of left) if (children.length && !named(f) && toMinor(f.amount) === minorOf(children)) totals.add(f);
  };
  addTotals();
  for (const r of inTurn(figures.filter(isRevised))) {
    const like = left.filter((f) => sameChild(f, r));
    // One for no child, with no such figure before it, revises the children's together.
    if (!named(r) && !like.length && left.length) totals.add(r);
    // Of several with nothing to tell them apart: the one, or all of them together, nearest its amount.
    const off = (list: Figure[]) => Math.abs(minorOf(list) - toMinor(r.amount));
    const old = totals.has(r) ? like : like.length > 1 ? [...like.map((f) => [f]), like].reduce((x, y) => (off(y) < off(x) ? y : x)) : like;
    if (old.some((f) => totals.has(f))) totals.add(r);
    for (const f of totals.has(r) ? left : old) if (given.get(f)! > given.get(r)!) given.set(r, given.get(f)!);
    left = [...left.filter((f) => !old.includes(f)), r];
  }
  addTotals();
  return { figures: figures.filter((f) => left.includes(f)), totals };
}

/** The days of the year a figure is for: up to its last day when it gives only that, and all of them when it gives none. */
function daysOf(f: Figure, ty: TaxYear): { from: string; to: string } {
  const from = f.periodStart && f.periodStart > ty.start ? f.periodStart : ty.start;
  const to = f.periodEnd && f.periodEnd < ty.end ? f.periodEnd : ty.end;
  return from <= to ? { from, to } : { from: ty.start, to: ty.end };
}

/**
 * Which of two documents' figures comes first: yours, then the latest given, one that says it is revised,
 * and the last recorded. Only what the two say of themselves counts, never another figure beside either.
 */
const inOrder = (s: Statement, g: Figure, t: Statement, f: Figure) =>
  Number(t.yours) - Number(s.yours) || t.given.get(f)!.localeCompare(s.given.get(g)!) || Number(isRevised(f)) - Number(isRevised(g)) || t.added.localeCompare(s.added) || t.order - s.order;
/** The figure of a statement that comes first: what it is listed by. */
const lead = (s: Statement) => s.figures.reduce((g, f) => (inOrder(s, f, s, g) < 0 ? f : g));

/** Does a document give one of its figures after another: by their dates, else a revised one after one that is not, and revisions in turn? */
function givenAfter(s: Statement, g: Figure, f: Figure): boolean {
  if (isRevised(g) && isRevised(f)) {
    const turns = inTurn(s.printed.filter(isRevised));
    return turns.indexOf(g) > turns.indexOf(f);
  }
  const byDate = g.date && f.date ? s.given.get(g)!.localeCompare(s.given.get(f)!) : 0;
  return byDate ? byDate > 0 : isRevised(g) && !isRevised(f);
}

/** The last total a document gives, if any of its figures is one. */
const lastTotal = (s: Statement) => s.figures.filter((f) => s.totals.has(f)).reduce<Figure | undefined>((x, f) => (x && givenAfter(s, x, f) ? x : f), undefined);

/**
 * What counts of the statements for the same days, the first to count first. Each figure goes by its own
 * day, so one is never replaced by an older one of another document that also gives newer ones. A figure
 * for no child by name (a total) may hold them all, so it is never added to another document's: the first
 * of them either counts, with its own document alone, or is itself replaced, and then replaces nothing.
 * A document that gives a total goes by the last of them there, whatever else it gives for no child.
 * A total holds the children's figures on its own document too: it counts without them, or they count
 * without it when the document gives one of them after it.
 */
function countedOf(list: Statement[]): Figure[] {
  const of = (which: (f: Figure) => boolean) => list.flatMap((s) => s.figures.filter(which).map((f) => ({ s, f })));
  /** Does all of one document's come before a figure of another? */
  const allBefore = (s: Statement, t: Statement, f: Figure) => s !== t && s.figures.every((g) => inOrder(s, g, t, f) < 0);
  // Each child's figures that no other document's for that child comes before.
  const latest = of(named).filter(({ s: t, f }) => !list.some((s) => s !== t && s.figures.some((g) => named(g) && sameChild(g, f) && inOrder(s, g, t, f) < 0)));
  // A document that gives every child's figure replaces all of an older one. One that only revises some
  // leaves the other children's as they were, and so does one that gives a total.
  const whole = list.filter((s) => s.figures.every(named) && !s.figures.every(isRevised));
  const children = latest.filter(({ s: t, f }) => !whole.some((s) => allBefore(s, t, f))).map(({ f }) => f);
  const [first] = of((f) => !named(f))
    .filter(({ s, f }) => f === (lastTotal(s) ?? f))
    .sort((a, b) => inOrder(a.s, a.f, b.s, b.f));
  if (!first) return children;
  const { s: own, f } = first;
  const total = lastTotal(own);
  const others = latest.filter(({ s }) => s !== own);
  // Only a document whose figures are all children's replaces it with them.
  const replaced = list.some((s) => s.figures.every(named) && allBefore(s, own, f)) || (others.length > 0 && others.every(({ s, f: g }) => inOrder(s, g, own, f) < 0));
  if (replaced) return children;
  if (!total) return own.figures.filter((g) => !named(g) || children.includes(g));
  // One child's figure alone replaces a total only when the total was for that child alone.
  const allGiven = children.length > 1 || own.printed.some((g) => named(g) && own.printed.some((x) => !named(x) && toMinor(x.amount) === toMinor(g.amount)));
  return allGiven && latest.some(({ s, f: g }) => s === own && givenAfter(own, g, total)) ? children : [total];
}

export function childBenefitOf(store: Store, ty: TaxYear): ChildBenefit {
  const all = store.figures.filter((f) => f.kind === 'child_benefit' && figureInYear(f, ty));
  // Each document's figures, for whatever days: one with no date goes by the others'.
  const documentOf = (f: Figure) => f.source.importId ?? f.id;
  const documents = new Map<string, Figure[]>();
  for (const f of all) (documents.get(documentOf(f)) ?? documents.set(documentOf(f), []).get(documentOf(f))!).push(f);
  const given = new Map([...documents].map(([id, figures]) => [id, daysGiven(figures)]));
  const statements = new Map<string, Statement>();
  for (const [order, f] of all.entries()) {
    const { from, to } = daysOf(f, ty);
    // A document's figures for the same days add up (one for each child); each of your own stands alone.
    const key = `${documentOf(f)}|${from}|${to}`;
    const there = statements.get(key);
    if (there) there.printed.push(f);
    else statements.set(key, { from, to, figures: [], printed: [f], totals: new Set(), yours: !f.source.importId, given: given.get(documentOf(f))!, added: f.createdAt, order });
  }
  const list = [...statements.values()]
    .map((s) => ({ ...s, ...revisedIn(s.printed, s.given) }))
    .sort((a, b) => inOrder(a, lead(a), b, lead(b)));
  const byDays = new Map<string, Statement[]>();
  for (const s of list) (byDays.get(`${s.from}|${s.to}`) ?? byDays.set(`${s.from}|${s.to}`, []).get(`${s.from}|${s.to}`)!).push(s);
  const stretches = [...byDays.values()].map((of): Stretch => ({ from: of[0]!.from, to: of[0]!.to, figures: countedOf(of) })).filter((s) => s.figures.length > 0);
  // Days that another stretch covers and more are in its figure. One with no figure covers none.
  const counted = stretches.filter((s) => !stretches.some((x) => x !== s && s.from >= x.from && s.to <= x.to));
  const figures = counted.sort((a, b) => a.from.localeCompare(b.from)).flatMap((s) => s.figures);
  const replaced = all.filter((f) => !figures.includes(f));
  const rows = store.transactions().filter((t) => t.date >= ty.start && t.date <= ty.end && t.amount > 0 && /CHILD BENEFIT/i.test(t.description) && !counted.some((s) => t.date >= s.from && t.date <= s.to));
  return { amount: fromMinor(sumFiguresGbp(store, figures) + sumGbp(store, rows)), figures, replaced, rows, overlap: counted.some((a, i) => counted.some((b, j) => i < j && a.from <= b.to && b.from <= a.to)) };
}
