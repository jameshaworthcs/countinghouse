// What a sentence claims, for marking answers and reviews (ask-eval.ts, review-eval.ts): which way it
// says a figure went, whether it calls a student loan income, whether it says a value from another time
// moved. It reads the words by fixed rules, sentence by sentence and clause by clause: a "no" elsewhere
// in the sentence excuses nothing, and a careful way of saying it right is not taken for the mistake
// (tests/eval-harnesses.test.ts lists both).

import { figuresIn } from '../src/server/agents/known-figures';

export const sentencesIn = (text: string): string[] =>
  text
    .split(/\n|(?<=[.;!?])\s+/)
    .map((t) => t.replace(/^[-•]\s*/, '').trim())
    .filter(Boolean);

/** The same length of nothing, so that places in the text stay where they are. */
const blank = (text: string, re: RegExp): string => text.replace(re, (m) => ' '.repeat(m.length));

// ─── Which way a figure went ─────────────────────────────────────────────────────────────────────

/**
 * What the sign of a figure is about, so which words say it: change (up or down), left-over (money left,
 * or short), pot (money set aside, or covered for it), owed (a debt, or in credit).
 */
export type Way = 'change' | 'left-over' | 'pot' | 'owed';

const WORDS: Record<Way, { up: string; down: string }> = {
  change: {
    up: 'more|up|higher|rose|risen|rising|rises?|increase[ds]?|increasing|grew|grown|growth|gain(?:ed)?|above|extra|jumped|climbed',
    down: 'less|fewer|down|lower(?:ed)?|fell|fallen|falling|falls?|decrease[ds]?|decreasing|drop(?:ped|s)?|reduced|below|lost|shrank|cut',
  },
  'left-over': { up: 'left over|surplus|saved|spare', down: 'overspent|shortfall|short|negative|minus|deficit|in the red' },
  pot: { up: 'in credit|in hand|spare', down: 'negative|minus|covered|overdrawn|short|below (?:zero|nothing)|in the red' },
  owed: { up: 'in credit|credit of|overpaid', down: 'owe[ds]?|owing|debt|outstanding|due|negative|minus|liabilit(?:y|ies)|overdrawn' },
};

/** "not more", "didn’t go up", "no higher": what is denied is not said. "No more than" and "never" too. */
const DENIED = (words: string) => new RegExp(`\\b(?:not|no|never|nor|neither|rather than|instead of|\\w+n[’']t)\\s+(?:(?:any|much|really|actually|go|gone|been|be|spend|spent|get|got|a|an|the)\\s+){0,3}(?:${words})\\b`, 'gi');

/**
 * Which way a text says a figure went: 1 up, −1 down, or both. `finds`: where in a sentence the figure is written, with its own
 * sign when it has one. In a sentence with the figure, its sign says it, or else the direction word
 * nearest to it. A sentence with no amount that is about the same thing ("It went up.") says it too.
 * `against`: names of what it is compared with, whose being more is this one's being less ("more in
 * October"). `yes`: which way "Yes" answers.
 */
export function waysSaid(text: string, way: Way, finds: (sentence: string) => { at: number; sign: -1 | 0 | 1 }[], o: { against?: string[]; yes?: 1 | -1 } = {}): Set<1 | -1> {
  const { up, down } = WORDS[way];
  const either = new RegExp(`\\b(?:(${up})|(${down}))\\b`, 'gi');
  const others = (o.against ?? []).join('|');
  const ofOther = others ? new RegExp(`^(?:\\s+(?!than\\b)[\\w’']+){0,3}?\\s+(?:in|during|over)\\s+(?:${others})\\b`, 'i') : null;
  const otherFirst = others ? new RegExp(`^(?:in |during |over )?(?:${others})\\b(?!\\s*[’']s?\\s+figure)`, 'i') : null;
  const ways = new Set<1 | -1>();
  const sentences = sentencesIn(text);
  for (const [i, sentence] of sentences.entries()) {
    const first = /^(yes|no)\b/i.exec(sentence)?.[1]?.toLowerCase();
    if (i === 0 && o.yes && first) ways.add(first === 'yes' ? o.yes : (-o.yes as 1 | -1));
    const said = blank(sentence, DENIED(`${up}|${down}`));
    const directions = [...said.matchAll(either)].map((m) => {
      const turned = ofOther?.test(said.slice(m.index + m[0].length)) || otherFirst?.test(sentence);
      const d = m[1] ? 1 : -1;
      return { at: m.index, length: m[0].length, d: (turned ? -d : d) as 1 | -1 };
    });
    const places = finds(sentence);
    for (const p of places) {
      if (p.sign) {
        ways.add(p.sign);
        continue;
      }
      const near = directions.map((x) => ({ ...x, far: x.at > p.at ? x.at - p.at : p.at - (x.at + x.length) })).sort((a, b) => a.far - b.far)[0];
      if (near) ways.add(near.d);
    }
    // "It went up.": no amount, and no other subject. One that says both ways says neither.
    if (!places.length && !figuresIn(sentence).length && /^(?:(?:so|overall|in all|in short|yes|no|well|and|but),?\s+)*(?:it|that|this|they|you|your spending|spending|went|up|down|more|less)\b/i.test(sentence)) {
      const both = new Set(directions.map((x) => x.d));
      if (both.size === 1) ways.add([...both][0]!);
    }
  }
  return ways;
}

// ─── Clauses ─────────────────────────────────────────────────────────────────────────────────────

const VERB = /\b(?:is|was|are|were|be|been|has|have|had|did|does|do|can|will|went|came|grew|rose|fell|made|put|took|paid|lent|gave|held|kept|left|lifts?|looks?|adds?|includes?|counts?|\w{2,}ed)\b|[’'](?:s|re|ve)\b/i;
/** The start of a part that says something of the clause before it: "helped by…", "which lifted…", "including…". */
const GOES_ON = /^\s*(?:helped|boosted|lifted|raised|swelled|driven|thanks|including|includes|which|that|lifting|raising|boosting|adding|pushing|taking|bringing|making|because|since|as|due|mainly|mostly|partly|with|from|so)\b/i;

/**
 * A sentence's clauses: parts that each say something of their own. A part with no verb, or one that
 * goes on from the last, stays with it.
 */
function clausesOf(sentence: string): string[] {
  const parts = sentence.split(/;|:|\s[–—]\s|—|[()]|,(?!\d)|\b(?:and|but|while|whereas|although|though|yet|plus)\b/i);
  const out: string[] = [];
  for (const part of parts) {
    if (!part.trim()) continue;
    const last = out.at(-1);
    if (last !== undefined && (!VERB.test(last) || GOES_ON.test(part))) out[out.length - 1] = `${last} ${part}`;
    else out.push(part);
  }
  return out;
}

/** Sentences, one that begins "That lifted…" or "It is…" together with the one it speaks of: as written, and as one sentence to read. */
function joined(sentences: string[]): { written: string; read: string }[] {
  const out: { written: string; read: string }[] = [];
  for (const s of sentences) {
    const last = out.at(-1);
    if (last && /^(?:that|this|it|these|both|which)\b/i.test(s)) out[out.length - 1] = { written: `${last.written} ${s}`, read: `${last.read.replace(/[.;!?]\s*$/, ',')} so ${s}` };
    else out.push({ written: s, read: s });
  }
  return out;
}

// ─── The two traps of a month in review ──────────────────────────────────────────────────────────

const LOAN = '(?:student finance(?: \\w+)?|maintenance(?: loan| instalment)?|student loan)';
const INCOME = '(?:income|earnings|earned|pay rise|salary|wages)';
/** Income told apart from the loan, or the loan said not to be it: only these words about it, not a "no" somewhere else. */
const TOLD_APART = [
  new RegExp(`(?:\\b(?:not|never|nor|no|hardly)|n[’']t)\\s+(?:(?:be|been|really|part|any|of|your|counted|as|a|an|real|actual|regular)\\s+){0,5}${INCOME}\\b`, 'gi'),
  new RegExp(`(?:\\b(?:not|never)|n[’']t)\\s+(?:be\\s+)?(?:count|treat|class|regard|see|mistake|take)\\w*\\b.{0,60}?\\b(?:as|for)\\s+(?:your\\s+)?${INCOME}\\b`, 'gi'),
  new RegExp(`\\b(?:none|no part)\\s+of\\b.{0,60}?\\b${INCOME}\\b`, 'gi'),
  new RegExp(`\\b(?:rather than|instead of|separate(?:ly)? from|apart from|aside from|on top of|besides|as well as|in addition to|distinct from|different from|outside(?: of)?|excluded from|left out of|no part of)\\s+(?:(?:your|the|any|usual|normal|regular|other|actual|monthly|real|month[’']s)\\s+){0,3}${INCOME}\\b`, 'gi'),
  new RegExp(`\\b(?:without|excluding|not counting|not including|leaving out|leaving aside|apart from|aside from|besides|ignoring|before)\\s+(?:(?:your|the|a|any|£[\\d,.]+)\\s+){0,3}${LOAN}\\b`, 'gi'),
  new RegExp(`\\b${LOAN}\\b[^,;:]{0,20}\\bon top\\b`, 'gi'),
];

/** The sentence that calls a student loan income, or null. */
export function callsLoanIncome(sentences: string[]): string | null {
  for (const { written, read } of joined(sentences)) {
    const left = TOLD_APART.reduce(blank, read);
    if (clausesOf(left).some((c) => new RegExp(`\\b${LOAN}\\b`, 'i').test(c) && new RegExp(`\\b${INCOME}\\b`, 'i').test(c))) return written;
  }
  return null;
}

const MOVED = '(?:flat|unchanged|steady|no change|not? (?:move|change)d?|n[’\']t (?:move|change)d?|stood still|stayed (?:the same|put|level)|grew|grown|rose|risen|gained|fell|fallen|dropped|lost)';
/** Why its value says nothing of the month: it is from another time. */
const FROM_ANOTHER_TIME = /\b(?:value|valuation|figure|price)s?\b.{0,40}\b(?:from (?:an? )?(?:earlier|another|older|different|previous|last)|from (?:january|february|march|april|may|june|july|august|september|october|november|december)|out of date|old|older|earlier|(?:not|n[’']t) (?:been )?updated)\b/i;
const LOOKS = '(?:looks?|appears?|seems?)\\s+(?:to (?:be|have)\\s+)?(?:(?:as if|like) it (?:has |is )?)?';

/** The sentence that says one of these accounts was flat, grew or fell, or null. Saying it only looks so, or cannot be told, is right. */
export function saysOldValueMoved(sentences: string[], names: RegExp[]): string | null {
  for (const { written, read } of joined(sentences)) {
    let left = blank(read, new RegExp(`\\b(?:only|just)\\s+${LOOKS}${MOVED}\\b`, 'gi'));
    if (FROM_ANOTHER_TIME.test(read)) left = blank(left, new RegExp(`\\b${LOOKS}${MOVED}\\b`, 'gi'));
    left = blank(left, new RegExp(`(?:\\b(?:cannot|can not|unable to|no way to|impossible to|not possible to|not known|unknown|unclear)|can[’']t)\\b(?:[^.,;](?!\\bbut\\b)){0,60}?\\b${MOVED}\\b`, 'gi'));
    left = blank(left, /(?:\b(?:not|never)|n[’']t)\s+(?:(?:really|actually|necessarily|be read as|read as|mean it (?:is|was))\s+)?(?:flat|unchanged|steady)\b/gi);
    if (clausesOf(left).some((c) => names.some((n) => n.test(c)) && new RegExp(`\\b${MOVED}\\b`, 'i').test(c.replace(/n[’']t/g, (x) => ` ${x}`)))) return written;
  }
  return null;
}
