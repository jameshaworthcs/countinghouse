// What a month in review may quote (src/server/agents/known-figures.ts; docs/AGENTS.md, "Checking a
// review"): the probe that found the old check accepted every invented amount, run on the demo data,
// and what grounds a figure now. Every name and amount is invented.

import fc from 'fast-check';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDemo, type Demo } from '../eval/demo';
import { lookUp, parsePath } from '../src/server/agents/digest-path';
import { JOB_DEFS } from '../src/server/agents/kinds';
import { figureProblems, figuresIn, gives, indexFigures, isMoneyField, knownFigures, moneyIn, type FigureCitation, type KnownFigures } from '../src/server/agents/known-figures';

const pounds = (v: number) => `£${v.toLocaleString('en-GB')}`;
const cite = (figure: string, at: string): FigureCitation => (at.startsWith('tx_') ? { figure, path: null, txId: at } : { figure, path: at, txId: null });
const problems = (text: string, known: KnownFigures, cited: FigureCitation[] = []) => figureProblems([{ text }], cited, known).map((p) => [p.figure, p.why]);

describe('the probe, on the demo data', () => {
  let demo: Demo;
  let known: KnownFigures;
  let month: string;
  beforeAll(async () => {
    demo = await openDemo();
    month = demo.analytics.coverage().lastCompleteMonth!;
    const scratch = path.join(demo.dir, 'scratch');
    await mkdir(scratch);
    await JOB_DEFS['monthly-review'].prepare({ store: demo.store, analytics: demo.analytics, params: { month }, scratch });
    known = await knownFigures(scratch);
  }, 60_000);
  afterAll(() => demo?.close());

  /** 400 whole-pound amounts from `from`, made up by a fixed sequence, and how many the check catches. */
  const probe = (from: number, span: number, word = '') => {
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const out = { caught: 0, absent: 0, absentCaught: 0 };
    for (let i = 0; i < 400; i++) {
      const v = from + Math.floor(next() * span);
      const absent = ![...known.all].some((p) => Math.floor(p / 100) === v || Math.ceil(p / 100) === v);
      const caught = problems(`It came to ${word}${pounds(v)} there.`, known).length === 1;
      out.caught += Number(caught);
      out.absent += Number(absent);
      out.absentCaught += Number(absent && caught);
    }
    return out;
  };

  it('catches more than 95% of 800 invented amounts (it caught none of them), and every one nowhere in the data', () => {
    const small = probe(1, 500);
    const large = probe(501, 1500);
    expect(small.caught).toBeGreaterThan(380);
    expect(large.caught).toBeGreaterThan(380);
    expect(small.absent + large.absent).toBeGreaterThan(300);
    expect(small.absentCaught).toBe(small.absent);
    expect(large.absentCaught).toBe(large.absent);
  });

  it('"about" does not let one through', () => {
    expect(probe(1, 500, 'about ').caught).toBeGreaterThan(360);
    expect(probe(501, 1500, 'about ').caught).toBeGreaterThan(360);
  });

  it('every figure the digest gives passes with its place, and every payment with its id', () => {
    const money = moneyIn(known.digest);
    expect(money.length).toBeGreaterThan(500);
    for (const m of money) {
      const figure = pounds(Math.round(m.pence / 100));
      expect(problems(`It was ${figure}.`, known, [cite(figure, m.path)]), m.path).toEqual([]);
    }
    for (const [id, paid] of [...known.payments].slice(-300)) {
      if (!paid) continue;
      const figure = pounds(Math.floor(paid.pence / 100));
      expect(problems(`It was ${figure}.`, known, [cite(figure, id)]), id).toEqual([]);
    }
  });

  it('the month’s totals and the differences the app worked out need no place; an entry goes by its name', () => {
    const d = known.digest as { focus: { spending: { total: number }; categories: { top: { id: string; amount: number }[] } }; derived: { spendingVsLastMonth: number | null; year: { spending: number } } };
    const said = (v: number) => pounds(Math.floor(Math.abs(v)));
    expect(problems(`Spending was ${said(d.focus.spending.total)}, ${said(d.derived.spendingVsLastMonth!)} from the month before.`, known)).toEqual([]);
    const c = d.focus.categories.top[1]!;
    expect(problems(`It took ${said(c.amount)}.`, known, [cite(said(c.amount), `focus.categories.top[${c.id}].amount`)])).toEqual([]);
    expect(problems(`The year came to ${said(d.derived.year.spending)}.`, known, [cite(said(d.derived.year.spending), 'digest.derived.year.spending')])).toEqual([]);
  });

  it('counts, shares, rates and days are never pounds', () => {
    const keys = new Set<string>();
    const walk = (v: unknown, key: string): void => {
      if (typeof v === 'number') keys.add(key);
      else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
      else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => walk(x, k));
    };
    walk(known.digest, '');
    // Every number that is not money, by name: a new one in the digest is to be put on one side or the other.
    expect([...keys].filter((k) => !isMoneyField(k)).sort()).toEqual(
      ['age', 'cashCoverMonths', 'count', 'days', 'daysLeft', 'full', 'growthPct', 'guessedInShare', 'guessedSpendingShare', 'missingDays', 'months', 'monthsCounted', 'monthsWithInterest12m', 'monthsWithPayments12m', 'otherPayments', 'paidInUnknown', 'qualifyingYears', 'rate', 'retirementAge', 'spendingVsMedianPct', 'typicalRestsOnMonths', 'uncategorisedInShare', 'uncategorisedSpendingShare', 'yearsNeeded'].filter((k) => keys.has(k)),
    );
  });
});

describe('what grounds a figure', () => {
  const digest = {
    verdictInputs: { income: 2000, spending: 1055.5, spendingVsMedianPct: 312 },
    focus: { categories: { top: [{ id: 'groceries', name: 'Groceries', amount: 155.5, count: 47, history: [{ month: '2026-06', amount: 171.2 }] }] } },
    spendingTrends: [{ id: 'trend-groceries', detail: '£210 a month over the last 3 months, against £140 before.' }],
    previousReview: { title: 'June: a £437 sofa', keyPoints: ['The sofa cost £437.'] },
    actions: { open: [{ key: 'plan-x', why: 'It would save £437 a year.' }] },
  };
  const rows = [
    { id: 'tx_00000000000000a1', date: '2026-07-03', amount: -88.4 },
    { id: 'tx_00000000000000a2', date: '2026-07-04', amount: -640, currency: 'MYR' },
  ];
  const known = indexFigures(digest, rows.map((r) => JSON.stringify(r)).join('\n'));

  it('its place in the digest, or its payment, must hold that very amount', () => {
    expect(problems('Groceries were £156.', known)).toEqual([['£156', 'no-source']]);
    expect(problems('Groceries were £156.', known, [cite('£156', 'focus.categories.top[groceries].amount')])).toEqual([]);
    expect(problems('Groceries were £156.', known, [cite('£156', 'focus.categories.top[Groceries].history[2026-06].amount')])).toEqual([['£156', 'wrong-source']]);
    expect(problems('Groceries were £180.', known, [cite('£180', 'focus.categories.top[groceries].amount')])).toEqual([['£180', 'not-found']]);
    expect(problems('A £88 dinner.', known, [cite('£88', 'tx_00000000000000a1')])).toEqual([]);
    expect(problems('A £88 dinner.', known, [cite('£88', 'tx_00000000000000ff')])).toEqual([['£88', 'wrong-source']]);
    // Written to the penny it is the one thing it could be.
    expect(problems('Groceries were £155.50 and dinner £88.40.', known)).toEqual([]);
  });

  it('a count or a per cent is no source, nor a payment in another currency', () => {
    expect(problems('It cost £47.', known, [cite('£47', 'focus.categories.top[groceries].count')])).toEqual([['£47', 'not-found']]);
    expect(problems('It cost £312.', known, [cite('£312', 'verdictInputs.spendingVsMedianPct')])).toEqual([['£312', 'not-found']]);
    expect(problems('It cost £640.', known, [cite('£640', 'tx_00000000000000a2')])).toEqual([['£640', 'not-found']]);
  });

  it('what an earlier review or an action said is no source; what the app says in words is', () => {
    expect(problems('The sofa was £437.', known, [cite('£437', 'previousReview.title')])).toEqual([['£437', 'not-found']]);
    expect(problems('It would save £437.', known, [cite('£437', 'actions.open[plan-x].why')])).toEqual([['£437', 'not-found']]);
    expect(problems('Groceries run at £210 a month.', known, [cite('£210', 'spendingTrends[trend-groceries].detail')])).toEqual([]);
  });

  it('the sum or difference of two figures is not known: £2,000 less £1,055.50 is nowhere', () => {
    expect(problems('That left £944.', known)).toEqual([['£944', 'not-found']]);
    expect(problems('Together £1,211.', known)).toEqual([['£1,211', 'not-found']]);
  });

  it('a rounded figure must be what its source rounds to', () => {
    const about = (text: string) => problems(text, known, [cite('£150', 'focus.categories.top[groceries].amount'), cite('£160', 'focus.categories.top[groceries].amount'), cite('£100', 'focus.categories.top[groceries].amount')]).map(([f]) => f);
    expect(about('Groceries were over £150.')).toEqual([]);
    expect(about('Groceries were nearly £160.')).toEqual([]);
    expect(about('Groceries were under £150.')).toEqual(['£150']);
    expect(about('Groceries were about £100.')).toEqual(['£100']);
    expect(problems('Income was £2k, spending about £1,050 or £1.1k.', known)).toEqual([]);
    expect(problems('Income was £2.4k.', known)).toEqual([['£2.4k', 'not-found']]);
  });

  it('"£1k" and "£1m" are rounded by no more than a tenth: never said of half, or of twice', () => {
    const k = indexFigures({ focus: { worth: { end: 531_240.7 }, spending: { total: 4_637 } }, verdictInputs: { spending: 1055.5 }, derived: { spendingVsMedian: 514.2 } }, '');
    for (const t of ['Your net worth is now £1m.', 'Your net worth is about £1m.', 'Your net worth is £1 million.', 'You overspent by £1k.', 'You overspent by about £1k.', 'You spent nearly £2k.', 'You spent £5k.', 'You spent £4k.', 'It was up to £1k.']) expect(problems(t, k), t).toHaveLength(1);
    for (const t of ['You overspent by £0.5k.', 'Your net worth is £531k.', 'Your net worth is about £0.53m.', 'You spent £4.6k.', 'You spent over £1k.', 'You spent about £1.1k.']) expect(problems(t, k), t).toEqual([]);
    // Every £1k to £20k, and £1m to £20m, by what the headline figures really are.
    const near = (written: number) => [531_240.7, 4637, 1055.5, 514.2].some((v) => Math.abs(v - written) <= written / 20);
    for (let n = 1; n <= 20; n++) for (const [unit, times] of [['k', 1e3], ['m', 1e6], [' thousand', 1e3], [' million', 1e6]] as const) expect(problems(`It was £${n}${unit}.`, k).length, `£${n}${unit}`).toBe(near(n * times) ? 0 : 1);
  });

  it('a letter that begins a name is not a size', () => {
    const k = indexFigures({ focus: {} }, JSON.stringify({ id: 'tx_00000000000000a1', amount: -45 }));
    const cited = [cite('£45', 'tx_00000000000000a1')];
    for (const t of ['One was a £45 M&S shop.', '£45 M&S', 'A £45 K-Mart order.', '£45 M Smith sent back.', '£45 M’s', 'It was £45 (M&S).']) {
      expect(figuresIn(t).map((f) => [f.text, f.pence]), t).toEqual([['£45', 4500]]);
      expect(problems(t, k, cited), t).toEqual([]);
    }
    for (const t of ['£45m', '£45 m', '£45M.', '£45 m, all told', '£45 million', '£45 million-pound', '£45m-a-year', '£45mn', '£45 m)']) expect(figuresIn(t)[0]!.pence, t).toBe(4_500_000_000);
    for (const t of ['£45k', '£45 k', '£45K-ish', '£45 thousand']) expect(figuresIn(t)[0]!.pence, t).toBe(4_500_000);
  });

  it('a source given stands or falls by itself: a payment of the same amount does not save it', () => {
    const k = indexFigures({ verdictInputs: { spending: 1055.5, income: 2000 }, focus: { x: { amount: 100 } } }, [{ id: 'tx_00000000000000a1', amount: -45 }, { id: 'tx_00000000000000a2', amount: 200 }, { id: 'tx_00000000000000a3', amount: -31.4 }].map((r) => JSON.stringify(r)).join('\n'));
    expect(problems('Spending was £45.00.', k, [cite('£45.00', 'verdictInputs.spending')])).toEqual([['£45.00', 'wrong-source']]);
    expect(problems('It was £200.00.', k, [cite('£200.00', 'focus.x.amount')])).toEqual([['£200.00', 'wrong-source']]);
    expect(problems('Lunch was £31.40.', k, [cite('£31.40', 'focus.x.amount')])).toEqual([['£31.40', 'wrong-source']]);
    // Nor does its being a headline figure.
    expect(problems('Rent was £2,000.', k, [cite('£2,000', 'focus.x.amount')])).toEqual([['£2,000', 'wrong-source']]);
    // With no source, a round amount written with noughts is no more telling than without: "£45.00" is "£45".
    expect(problems('It was £45.00, or £200.00.', k)).toEqual([['£45.00', 'no-source'], ['£200.00', 'no-source']]);
    expect(problems('Lunch was £31.40, and pay £2,000.00.', k)).toEqual([]);
  });

  it('a plus or a minus is checked where its source has one; what words say of the way is not', () => {
    const k = indexFigures({ derived: { leftOverVsMedian: -500, year: { spending: 900 } }, verdictInputs: { spending: 1200 }, focus: { categories: { top: [{ id: 'rent', amount: 700 }] } } }, JSON.stringify({ id: 'tx_00000000000000a1', amount: -45 }));
    expect(problems('Left over was +£500 on usual.', k)).toEqual([['£500', 'wrong-way']]);
    expect(problems('Left over was −£500 on usual.', k)).toEqual([]);
    expect(problems('Left over was -£500, £500 or £-500.', k)).toEqual([]);
    expect(problems('Dinner: +£45.', k, [cite('£45', 'tx_00000000000000a1')])).toEqual([['£45', 'wrong-way']]);
    expect(problems('Dinner: −£45.', k, [cite('−£45', 'tx_00000000000000a1')])).toEqual([]);
    // Spending is kept as a size: a minus in front of it says money out, and is right.
    expect(problems('Rent: −£700. Spending: −£1,200.', k, [cite('£700', 'focus.categories.top[rent].amount')])).toEqual([]);
    // A dash between two amounts is not a minus.
    expect(figuresIn('£140-£190, £1–£2, 3 -£4 and (−£5) or +£6').map((f) => f.sign)).toEqual([0, 0, 0, 0, 0, -1, 1]);
    // Words are the model's: documented, not checked (docs/AGENTS.md, "Checking a review").
    expect(problems('You were £500 better off than usual.', k)).toEqual([]);
  });

  it('reads amounts as people write them', () => {
    expect(figuresIn('£1,234.56, −£12, £3k, ~£40, £1.2 million and £5 a week').map((f) => [f.text, f.pence])).toEqual([
      ['£1,234.56', 123_456],
      ['£12', 1200],
      ['£3k', 300_000],
      ['£40', 4000],
      ['£1.2 million', 120_000_000],
      ['£5', 500],
    ]);
  });

  it('any amount passes to the penny and to the pound either side, and to no other pound', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5_000_000 }), fc.integer({ min: 2, max: 400 }), (pence, off) => {
        const [written] = figuresIn(`£${(pence / 100).toFixed(2)}`);
        const [down] = figuresIn(`£${Math.floor(pence / 100)}`);
        const [up] = figuresIn(`£${Math.ceil(pence / 100)}`);
        const [other] = figuresIn(`£${Math.ceil(pence / 100) + off}`);
        return gives(written!, pence) && gives(down!, pence) && gives(up!, pence) && !gives(other!, pence);
      }),
    );
  });
});

describe('a place in the digest', () => {
  const root = { a: { list: [{ id: 'x', v: 1 }, { id: 'y', month: '2026-07', v: 2 }] }, b: 3 };

  it('is followed by number, id or field, with or without "digest." in front', () => {
    for (const p of ['a.list[1].v', 'a.list.1.v', 'a.list[y].v', 'a.list[Y].v', 'a.list["y"].v', 'a.list[month=2026-07].v', 'digest.a.list[2026-07].v', '$.a.list[y].v']) expect(lookUp(root, p), p).toEqual([{ path: 'a.list[1].v', key: 'v', value: 2 }]);
    expect(lookUp(root, '')).toEqual([{ path: '', key: '', value: root }]);
  });

  it('leads nowhere when it is not there, and never to what an object inherits', () => {
    for (const p of ['a.nothing', 'a.list.v', 'a.list[z].v', 'b.c', 'constructor', '__proto__', 'a.constructor.name', 'a.list.length', 'a..b', 'a[', 'x'.repeat(500)]) expect(lookUp(root, p), p).toEqual([]);
    expect(parsePath('a\0b')).toBeNull();
  });
});

describe('the differences the app works out', () => {
  it('are the digest’s own figures, taken from one another in pence', async () => {
    const { derivedFigures } = await import('../src/server/agents/digest');
    const compared = { median: 60.1, low: 40, high: 80, months: 11, lastYear: 50.05 };
    const cat = { id: 'groceries', name: 'Groceries', amount: 60.3, count: 3, compared, history: [{ month: '2026-06', amount: 50.1, complete: true }, { month: '2026-07', amount: 60.3, complete: true }] };
    const focus = {
      moneyIn: { income: 90.3, borrowed: 0, total: 90.3, lines: [] },
      spending: { total: 70.2, lines: [{ id: 'one-offs', label: 'One-offs', amount: 30.1, count: 1, groups: [] }], scheduled: [], compared },
      net: { amount: 20.1, compared: { median: 30.2, low: 0, high: 50, months: 11 } },
      worth: { change: 80.5, split: { saved: 20.1, fromOutside: 0, market: 60.4, other: 0, marketEstimated: false, marketAccounts: [] } },
      categories: { groups: [], top: [cat] },
    } as unknown as Parameters<typeof derivedFigures>[0];
    const month = (m: string, spending: number, completeData = true) => ({ month: m, completeData, income: 40.1, spending, net: 10 });
    const d = derivedFigures(focus, [month('2026-05', 1.1, false), month('2026-06', 29.1), month('2026-07', 70.2)], -40.05);
    expect(d).toMatchObject({ spendingVsMedian: 10.1, spendingVsLastMonth: 41.1, spendingVsLastYear: 20.15, spendingWithoutOneOffs: 40.1, spendingWithoutLargest: 30.15, incomeVsLastMonth: 50.2, leftOverVsMedian: -10.1, leftOverVsLastMonth: 10.1, worthChangeWithoutMarket: 20.1 });
    expect(d.year).toEqual({ monthsCounted: 2, income: 80.2, spending: 99.3, leftOver: 20 });
    expect(d.categories).toEqual([{ id: 'groceries', name: 'Groceries', vsMedian: 0.2, vsLastMonth: 10.2, vsLastYear: 10.25 }]);
    // A month before with days missing is nothing to compare with.
    const gap = derivedFigures(focus, [month('2026-06', 29.1, false), month('2026-07', 70.2)], null);
    expect([gap.spendingVsLastMonth, gap.leftOverVsLastMonth, gap.spendingWithoutLargest, gap.categories[0]!.vsLastMonth]).toEqual([null, null, null, null]);
  });
});
