// A minus as documents and web pages print it (−, or a dash) is the one on the keyboard, in every field an amount
// is typed or pasted in. Every figure is invented.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, useState, type ComponentType, type Context, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { amountError, amountOf, balanceAmountsOf, exchangeRatesOf, NOT_AN_AMOUNT, NOT_NEGATIVE, taxFigureErrorsOf, taxFigureOf } from '../src/web/lib/amount-forms';
import { flipSign, numberTyped, parseNumberText, typedAmount } from '../src/web/lib/format';

// A .tsx module: the server's typecheck of the tests has no JSX, so its types are given here.
const uiPath = '../src/web/components/ui';
const { Button, NOT_A_NUMBER, NumberSlipsContext, useNumberText } = (await import(/* @vite-ignore */ uiPath)) as {
  Button: ComponentType<{ saves?: boolean; children: string }>;
  NOT_A_NUMBER: string;
  NumberSlipsContext: Context<{ slips: number; add: () => () => void }>;
  useNumberText: (value: number | undefined, onValue: (v: number | undefined) => void) => { text: string; onText: (t: string) => void; onLeave: () => void; invalid: object; problem: ReactNode };
};

const taxYear = '2025/26';

describe.each(['−', '–', '—', '‒'])('a minus printed %s', (minus) => {
  it('makes a tax figure a refund, with or without a pound sign', () => {
    for (const amount of [`${minus}120.50`, `${minus}£120.50`, `£${minus}120.50`, ` ${minus} 120.50 `]) {
      expect(taxFigureOf({ amount, taxYear }), amount).toEqual({ amount: -120.5, taxYear });
      expect(taxFigureErrorsOf({ amount, taxYear }), amount).toEqual({});
    }
  });

  it('makes a balance one you owe', () => {
    expect(balanceAmountsOf({ balance: `${minus}1,200.00`, contributions: '', annualIncome: '' })).toEqual({ balance: -1_200 });
  });

  it('is said to be a minus where there can be none', () => {
    expect(amountOf(`${minus}120.50`)).toBeNull();
    expect(amountError(`${minus}120.50`)).toBe(NOT_NEGATIVE);
  });

  it('is no amount alone, twice, or inside one', () => {
    for (const text of [minus, `${minus}${minus}5`, `12${minus}50`, `50${minus}`]) expect(amountError(text, { signed: true }), text).toBe(NOT_AN_AMOUNT);
  });

  it('is read in a number field, and changed by its ± button', () => {
    expect(parseNumberText(`${minus}£1,234.56`)).toBe(-1234.56);
    expect(parseNumberText(minus)).toBeNull();
    expect(parseNumberText(`12${minus}50`)).toBeNull();
    expect(flipSign(`${minus}12.5`)).toBe('12.5');
  });
});

/** Commas that are not in threes: a slip to put right, never guessed at. */
const SLIPS = ['12,34', '1,2', '1,,000', ',500', '1,000,', '1234,567', '1,2345', '1,250,00', '1.5,00', '12 34', '1,250 000'];

describe.each(['', '-', '−', '£', '£−', '−£'])('commas in the wrong place, after “%s”', (before) => {
  it.each(SLIPS)('%s is no amount in any field one is typed in', (slip) => {
    const text = `${before}${slip}`;
    expect(amountOf(text, { signed: true })).toBeNull();
    expect(parseNumberText(text)).toBeNull();
    expect(typedAmount(text)).toBeNull();
  });
});

it('commas and spaces in threes are read as before, and so is a figure of any precision', () => {
  for (const [text, n] of [['1,234', 1234], ['−£1,234,567.89', -1234567.89], ['1 234.50', 1234.5], ['1,234.', 1234], ['5.12345', 5.12345], ['1234567', 1234567]] as const) expect(parseNumberText(text), text).toBe(n);
  // An amount in an account's own currency, as the split and correction forms take it.
  expect([typedAmount('$1,234.50'), typedAmount('−1,234.50'), typedAmount('12.5'), typedAmount('')]).toEqual([1234.5, -1234.5, 12.5, null]);
});

it('text that is no number leaves a number field what it held: not nothing, and not the last number on the way', () => {
  // As "12,34" is typed over £75; "1,2" is on the way to "1,234" too.
  expect(['1', '12', '12,', '12,3', '12,34', '12,345'].map((t) => numberTyped(t, 75))).toEqual([{ value: 1, slip: false }, { value: 12, slip: false }, { value: 75, slip: true }, { value: 75, slip: true }, { value: 75, slip: true }, { value: 12345, slip: false }]);
  for (const text of ['−12,34', '-', '−', '.', '-£', 'abc']) expect(numberTyped(text, 75), text).toEqual({ value: 75, slip: true });
  // Emptied, it holds none.
  expect(numberTyped('', 75)).toEqual({ value: undefined, slip: false });
});

describe('a form with a number field whose text is no number', () => {
  /** The field once this is typed over £75 and it is left: what it reported, and what it shows. */
  const typedOver75 = (text: string) => {
    const reported: (number | undefined)[] = [];
    const Typed = () => {
      const [done, setDone] = useState(false);
      const f = useNumberText(75, (v) => reported.push(v));
      if (!done) {
        f.onText(text);
        f.onLeave();
        setDone(true);
      }
      return createElement('div', f.invalid, f.text, f.problem);
    };
    const html = renderToStaticMarkup(createElement(Typed));
    return { reported, html };
  };

  it('keeps the text and says what is wrong with it, and changes nothing', () => {
    for (const text of ['−12,34', '12,34', '-']) {
      const { reported, html } = typedOver75(text);
      expect(reported, text).toEqual([]);
      expect(html).toContain('aria-invalid="true"');
      expect(html).toContain(`>${text}<`);
      expect(html).toContain(NOT_A_NUMBER);
    }
  });

  it('shows the value again when the text is a number', () => {
    const { reported, html } = typedOver75('−12.34');
    expect(reported).toEqual([-12.34]);
    expect(html).toBe('<div>75</div>');
  });

  it('cannot be saved, though its other buttons work', () => {
    const drawn = (slips: number) => renderToStaticMarkup(createElement(NumberSlipsContext.Provider, { value: { slips, add: () => () => undefined } }, createElement(Button, { saves: true, children: 'Save' }), createElement(Button, { children: 'Cancel' })));
    expect(drawn(0)).not.toContain('disabled=""');
    expect(drawn(1).match(/disabled=""[^>]*>[^<]*/g)).toEqual([expect.stringContaining('Save')]);
  });

  /** Each file with a number field in it, and how many of its buttons save one. A new one is added here with its own. */
  const SAVES: Record<string, number> = {
    'components/CompanyDividends.tsx': 1,
    'components/CompanyFiling.tsx': 3,
    'components/CompanyFilings.tsx': 1,
    'components/CompanyLedger.tsx': 3,
    // It works figures out, and saves none.
    'components/CompanySalaryModel.tsx': 0,
    'components/CompanySettings.tsx': 1,
    'components/CompanyVat.tsx': 1,
    'components/EarmarkSetup.tsx': 1,
    'components/Earmarks.tsx': 1,
    // The import page saves these (pages/Review.tsx).
    'components/ReviewCards.tsx': 0,
    'components/ReviewRows.tsx': 0,
    'components/ReviewSection.tsx': 0,
    'components/TaxReturn.tsx': 2,
    'components/cgt/LossesLeft.tsx': 1,
    'components/cgt/Rate.tsx': 1,
    'components/cgt/Records.tsx': 1,
    // Planning saves nothing.
    'components/planning/fields.tsx': 0,
    'pages/settings/ProfileForm.tsx': 1,
  };
  it('is every form with one', async () => {
    const web = fileURLToPath(new URL('../src/web/', import.meta.url));
    const found: Record<string, number> = {};
    for (const file of (await readdir(web, { recursive: true })).filter((f) => f.endsWith('.tsx') && f !== 'components/ui.tsx')) {
      const text = await readFile(path.join(web, file), 'utf8');
      if (!text.includes('<NumberInput')) continue;
      const controls = text.includes('<SaveBar') ? text + await readFile(path.join(web, 'pages/settings/SaveBar.tsx'), 'utf8') : text;
      found[file] = controls.match(/<Button\b[^>]*? saves\b/g)?.length ?? 0;
    }
    expect(found).toEqual(SAVES);
    // An import is committed by a key too, so the page asks for itself.
    const review = await readFile(path.join(web, 'pages/Review.tsx'), 'utf8');
    expect(review).toMatch(/const ready = [^;]*!slips/);
    expect(review).toMatch(/<Button\b[^>]*? saves\b/);
  });
});

it('exchange rates are read all or none, so a slip in one never drops it', () => {
  expect(exchangeRatesOf('USD=0.74, eur = .85,')).toEqual({ USD: 0.74, EUR: 0.85 });
  expect(exchangeRatesOf('')).toEqual({});
  for (const text of ['USD=0,74, EUR=0.85', 'USD=−0.74', 'USD=', 'USD=0', 'USDX=1']) expect(exchangeRatesOf(text), text).toBeNull();
});

describe('the ± button', () => {
  it.each([
    ['£−120.50', '£120.50'],
    ['£-120.50', '£120.50'],
    ['£ − 120.50', '£120.50'],
    ['−£120.50', '£120.50'],
    ['− 120.50', '120.50'],
    ['−−120.50', '120.50'],
    ['£120.50', '-£120.50'],
    ['120.50', '-120.50'],
  ])('turns %s into %s', (text, flipped) => expect(flipSign(text)).toBe(flipped));

  it('there and back is the amount it was, with one minus at most', () => {
    for (const text of ['£−120.50', '−£1,120.50', '−120.50', '£120.50', '120.50']) {
      const once = flipSign(text);
      expect(parseNumberText(once), text).toBe(-parseNumberText(text)!);
      expect(parseNumberText(flipSign(once)), text).toBe(parseNumberText(text));
      expect((once.match(/[-−]/g) ?? []).length, text).toBeLessThanOrEqual(1);
    }
  });
});
