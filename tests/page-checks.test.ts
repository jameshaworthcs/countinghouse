// What `npm run screens` makes of what it finds on a page (scripts/page-checks.ts): which text is an
// amount left readable, or cut in half at an edge. All figures are invented.

import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { blurHides, cutFigures, readableFigures } from '../scripts/page-checks';

describe('what privacy mode left readable', () => {
  const text = (t: string) => readableFigures([{ kind: 'text', text: t, where: 'div > p' }]);

  it('is an amount with its currency, or one with pence, or a whole-pound field or grouped amount', () => {
    expect(text('You paid £1,234.56 in')).toEqual(['£1,234.56 can be read in div > p: “You paid £1,234.56 in”']);
    expect(text('1,234.56')).toHaveLength(1);
    expect(text('52,000')).toHaveLength(1);
    expect(readableFigures([{ kind: 'field', text: '52000', where: 'input#pay' }])).toHaveLength(1);
    expect(readableFigures([{ kind: 'field', text: '2026', where: 'input#year' }])).toEqual([]);
    expect(readableFigures([{ kind: 'label', text: 'Oct: £12', where: 'svg > rect' }])).toEqual(['£12 can be read in the label of svg > rect: “Oct: £12”']);
  });

  it('is not a date, a count, a share or a version', () => {
    for (const t of ['24 Dec 2026', '1,816 transactions', '4.25%', '2026/27', 'version 2.1.356']) expect(text(t), t).toEqual([]);
  });

  it('is said once for each place', () => {
    expect(text('£5')).toEqual(text('£5'));
    expect(readableFigures([1, 2, 3].map(() => ({ kind: 'title' as const, text: '£5.00', where: 'button' })))).toHaveLength(1);
  });
});

describe('a blur', () => {
  it('hides text only when it grows with it: what hides 14px leaves a 48px total to be read', () => {
    expect(blurHides({ blur: 7, font: 14 })).toBe(true);
    expect(blurHides({ blur: 7, font: 48 })).toBe(false);
    expect(blurHides({ blur: 24, font: 48 })).toBe(true);
    expect(blurHides({ blur: 0, font: 0 })).toBe(false);
    const total = (blur: number) => readableFigures([{ kind: 'text', text: '£123,456', where: 'section > div', blurred: { blur, font: 48 } }]);
    expect(total(7)).toEqual(['£123,456 is blurred by only 7px at 48px, so it can be read in section > div: “£123,456”']);
    expect(total(24)).toEqual([]);
  });

  it('is asked for by the size of the text, at every size the app has', async () => {
    const css = await readFile(new URL('../src/web/index.css', import.meta.url), 'utf8');
    const [, least, em] = /\[data-privacy='on'\] \.sensitive \{\s*filter: blur\(max\((\d+)px, ([\d.]+)em\)\)/.exec(css)!;
    for (const font of [11, 12, 14, 16, 22, 48, 72]) expect(blurHides({ blur: Math.max(Number(least), Number(em) * font), font }), `${font}px`).toBe(true);
    // No rule of its own for hovering, or any other state, that shows it again.
    expect(css.match(/\[data-privacy='on'\][^{]*\{/g)).toHaveLength(2);
  });
});

describe('what an edge cuts through', () => {
  it('matters when it is an amount, not a date or a count', () => {
    const cut = (t: string, piece: string) => cutFigures([{ text: t, where: 'div', piece }]);
    expect(cut('£121,349', '£121,349')).toEqual([{ text: '£121,349', where: 'div' }]);
    expect(cut('to 31 Oct 2026', '2026')).toEqual([]);
    expect(cut('12 payments, £40.00', '12')).toEqual([]);
    expect(cut('12 payments, £40.00', '£40.00')).toHaveLength(1);
    // A field an amount is typed in, whatever is in it.
    expect(cut('the field Amount of Tax', '')).toHaveLength(1);
  });
});
