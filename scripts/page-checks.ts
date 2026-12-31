// What `npm run screens` checks of a page beyond how it looks: that nothing runs off its side, that
// privacy mode leaves no figure readable, and that axe-core finds nothing serious. The parts that run in
// the page are strings, because scripts are type-checked without the DOM library.

import axe from 'axe-core';
import type { Page } from 'puppeteer-core';
import { figureParts } from '../src/web/lib/privacy';

// ─── Sideways ────────────────────────────────────────────────────────────────────────────────────

/** Shared by the checks in the page: a short way to say which element, and whether one is drawn. */
const IN_PAGE = `
  const nameOf = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.body && parts.length < 3; e = e.parentElement) {
      const label = e.id ? '#' + e.id : e.getAttribute('role') ? '[role=' + e.getAttribute('role') + ']' : '';
      parts.unshift(e.tagName.toLowerCase() + label);
    }
    return parts.join(' > ');
  };
  const drawn = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  /** For a screen reader only: a dot, or clipped to nothing. */
  const unseen = (r) => r.width <= 1 || r.height <= 1;
`;

interface Wide {
  scrollWidth: number;
  culprits: string[];
  /** Dialogs that run off the screen. */
  off: string[];
}
export interface Clipped {
  text: string;
  where: string;
}

/**
 * The page's own width against the one asked for, never `window.innerWidth`: a phone widens that to fit
 * a page that is too wide, and the page then never seems to be.
 */
const wideIn = (width: number) => `(() => {
  ${IN_PAGE}
  const root = document.documentElement;
  const culprits = [];
  if (root.scrollWidth > ${width}) {
    const scrolls = (el) => { for (let e = el.parentElement; e && e !== root; e = e.parentElement) if (getComputedStyle(e).overflowX !== 'visible') return true; return false; };
    for (const el of document.body.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.right > ${width} + 1 && !unseen(r) && drawn(el) && !scrolls(el)) culprits.push(nameOf(el) + ' to ' + Math.round(r.right) + 'px');
    }
  }
  // A dialog is fixed to the screen, so running off it never widens the page.
  const off = [...document.querySelectorAll('[role="dialog"]')].filter((d) => { const r = d.getBoundingClientRect(); return r.left < -1 || r.right > ${width} + 1; }).map(nameOf);
  return { scrollWidth: root.scrollWidth, culprits: culprits.slice(-3), off };
})()`;

/**
 * Text cut through by the edge of the box it is in (one that scrolls sideways, or one that hides or
 * trims what does not fit), as that box first shows it: each with the text, for `cutFigures`. And the
 * fields amounts are typed in, whole (no `piece`).
 */
const CUT = `(() => {
  ${IN_PAGE}
  const out = [];
  for (const box of document.body.querySelectorAll('*')) {
    if (box.scrollWidth <= box.clientWidth + 1 || box.clientWidth < 2) continue;
    if (getComputedStyle(box).overflowX === 'visible' || !drawn(box)) continue;
    const b = box.getBoundingClientRect();
    const right = b.left + box.clientLeft + box.clientWidth;
    const texts = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    for (let n = texts.nextNode(); n; n = texts.nextNode()) {
      if (!/\\d/.test(n.data) || !drawn(n.parentElement)) continue;
      const range = document.createRange();
      // Digit by digit would be slow: each run of a figure's characters is one piece.
      for (const m of n.data.matchAll(/[-−+£$€]*\\d[\\d,.]*/g)) {
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const r = range.getBoundingClientRect();
        if (!unseen(r) && r.left < right - 1 && r.right > right + 1) out.push({ text: n.data.trim(), where: nameOf(box), piece: m[0] });
      }
    }
    // A field for an amount (it is private, so marked): cut, what is typed in it can be too.
    for (const f of box.querySelectorAll('input.sensitive')) {
      const r = f.getBoundingClientRect();
      if (drawn(f) && r.left < right - 1 && r.right > right + 1) out.push({ text: 'the field ' + (f.getAttribute('aria-label') || f.name || ''), where: nameOf(box), piece: '' });
    }
  }
  return out;
})()`;

/** Of the text an edge cuts through, the amounts: half of one can be taken for another. */
export function cutFigures(cut: (Clipped & { piece: string })[]): Clipped[] {
  return cut.filter((c) => !c.piece || figureParts(c.text).some((p) => p.figure && p.text.includes(c.piece.replace(/[.,]$/, '')))).map(({ text, where }) => ({ text, where }));
}

export async function sidewaysProblems(page: Page, width: number): Promise<string[]> {
  const { scrollWidth, culprits, off } = (await page.evaluate(wideIn(width))) as Wide;
  const cut = (await page.evaluate(CUT)) as (Clipped & { piece: string })[];
  return [
    ...(scrollWidth > width ? [`the page is ${scrollWidth}px wide on a ${width}px screen${culprits.length ? `: ${culprits.join('; ')}` : ''}`] : []),
    ...off.map((d) => `${d} runs off a ${width}px screen`),
    ...[...new Set(cutFigures(cut).map((c) => `an amount is cut off at the edge of ${c.where}: “${c.text.slice(0, 60)}”`))],
  ];
}

// ─── Privacy mode ────────────────────────────────────────────────────────────────────────────────

export interface Readable {
  kind: 'text' | 'field' | 'option' | 'title' | 'label';
  text: string;
  where: string;
  /** How much it is blurred, and the size of its text, in pixels: whether that hides it is `blurHides`. */
  blurred?: { blur: number; font: number };
}

/**
 * The least blur that hides text, as a share of its own size: 7px hides 14px, and leaves a 48px total as
 * readable as if it were not there. The page asks for half (src/web/index.css); under this it can be made out.
 */
const LEAST_BLUR = 0.4;
export const blurHides = ({ blur, font }: { blur: number; font: number }): boolean => blur > 0 && blur >= LEAST_BLUR * font;

/**
 * Everything with a digit in it that can be read, in privacy mode: text (a chart's too), what fields
 * hold, lists to choose from, hover titles and names for screen readers. What is blurred says by how much, by
 * the blur actually drawn and not by the class that asks for it. Not what says it is public (`data-public`). A hover title and an open list are drawn by the browser and never blurred, so being
 * inside something blurred does not excuse those.
 */
const READABLE = `(() => {
  ${IN_PAGE}
  // What is folded away is a click from being seen.
  for (const d of document.querySelectorAll('details:not([open])')) d.open = true;
  const blur = new Map();
  // In pixels: one inside another adds to it, as the squares do.
  const blurOf = (el) => {
    if (!el || el === document.documentElement) return 0;
    if (!blur.has(el)) blur.set(el, Math.hypot(Number(/blur\\(([\\d.]+)px\\)/.exec(getComputedStyle(el).filter)?.[1] ?? 0), blurOf(el.parentElement)));
    return blur.get(el);
  };
  const blurred = (el) => blurOf(el) > 0;
  const howBlurred = (el) => (blurred(el) ? { blurred: { blur: Math.round(blurOf(el) * 10) / 10, font: parseFloat(getComputedStyle(el).fontSize) } } : {});
  const isPublic = (el) => Boolean(el.closest('[data-public]'));
  const out = [];
  const add = (kind, el, text, more) => { if (text && /\\d/.test(text)) out.push({ kind, text: text.trim(), where: nameOf(el), ...more }); };
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let last = null;
  for (let n = texts.nextNode(); n; n = texts.nextNode()) {
    const el = n.parentElement;
    if (!el || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|OPTION)$/.test(el.tagName)) continue;
    // React writes one sentence as several texts side by side: read them as one.
    let beside = last && last.node.nextSibling;
    while (beside && beside.nodeType === Node.COMMENT_NODE) beside = beside.nextSibling;
    if (beside === n) { last.node = n; if (last.entry) last.entry.text += n.data; continue; }
    last = { node: n, entry: null };
    if (el.tagName.toLowerCase() === 'title' && el.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      if (!isPublic(el)) out.push(last.entry = { kind: 'title', text: n.data, where: nameOf(el) });
      continue;
    }
    if (isPublic(el) || !drawn(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    if (unseen(range.getBoundingClientRect())) continue;
    out.push(last.entry = { kind: 'text', text: n.data, where: nameOf(el), ...howBlurred(el) });
  }
  for (const el of document.querySelectorAll('input, textarea')) {
    if (/^(checkbox|radio|hidden|file|password)$/.test(el.type) || isPublic(el) || !drawn(el)) continue;
    add('field', el, el.value || el.placeholder, howBlurred(el));
  }
  for (const el of document.querySelectorAll('select')) if (drawn(el) && !isPublic(el)) { for (const o of el.options) add('option', el, o.text); for (const g of el.querySelectorAll('optgroup[label]')) add('option', el, g.getAttribute('label')); }
  for (const el of document.querySelectorAll('datalist option')) if (!isPublic(el)) add('option', el, el.value || el.textContent);
  for (const el of document.querySelectorAll('[title]')) if (drawn(el) && !isPublic(el)) add('title', el, el.getAttribute('title'));
  for (const el of document.querySelectorAll('[aria-label], [aria-valuetext], [aria-description], [alt]')) {
    if (!drawn(el) || isPublic(el) || blurred(el)) continue;
    for (const a of ['aria-label', 'aria-valuetext', 'aria-description', 'alt']) add('label', el, el.getAttribute(a));
  }
  return out.filter((x) => /\\d/.test(x.text));
})()`;

/** Comma-grouped whole-pound amounts not followed by a non-money count noun (catches unblurred "52,000"). */
const GROUPED_AMOUNT = /(?<![\d.,£$€¥])[-−+]?\d{1,3}(?:,\d{3})+(?![\d.,])(?!\s?(?:transactions?|payments?|rows?|items?|days?|months?|years?|accounts?|imports?|entries|records?|companies|holdings?|results?|matches?|paths?|simulations?|people|shares?|units?|words?|lines?|pages?|steps?|tokens?|amounts?)\b)/gi;
/** Plain whole-pound numbers in an unblurred numeric field (≥3 digits, excluding 4-digit years like 2026). */
const FIELD_WHOLE = /^[-−+]?(\d{3,}|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;
const PLAIN_YEAR = /^(?:19|20)\d{2}$/;

/** Of what can be read, the amounts: what the app itself calls a figure (src/web/lib/privacy.ts), plus whole-pound fields and comma-grouped whole amounts. */
export function readableFigures(readable: Readable[]): string[] {
  const seen = new Set<string>();
  const record = (r: Readable, matched: string) => seen.add(`${matched.trim()} ${r.blurred ? `is blurred by only ${r.blurred.blur}px at ${r.blurred.font}px, so it can be read` : 'can be read'} in ${r.kind === 'text' ? '' : `the ${r.kind} of `}${r.where}: “${r.text.replace(/\s+/g, ' ').trim().slice(0, 90)}”`);
  for (const r of readable) {
    if (r.blurred && blurHides(r.blurred)) continue;
    for (const p of figureParts(r.text)) if (p.figure) record(r, p.text);
    for (const m of r.text.matchAll(GROUPED_AMOUNT)) record(r, m[0]);
    if (r.kind === 'field' && FIELD_WHOLE.test(r.text.trim()) && !PLAIN_YEAR.test(r.text.trim())) record(r, r.text);
  }
  return [...seen];
}

/** Turns privacy mode on with the app's own button, as a person would, and reads what is left. */
export async function privacyProblems(page: Page): Promise<string[]> {
  const on = await page.evaluate(`(() => {
    if (document.documentElement.dataset.privacy === 'on') return true;
    const button = document.querySelector('button[aria-label^="Hide amounts"]');
    if (!button) return false;
    // A dialog keeps the pointer out of the page behind it: pressed directly.
    button.click();
    return true;
  })()`);
  if (!on) return ['there is no button to turn privacy mode on'];
  await page.waitForFunction(`document.documentElement.dataset.privacy === 'on'`, { timeout: 5_000 });
  return readableFigures((await page.evaluate(READABLE)) as Readable[]);
}

/** The command palette says no amount whatever the mode: its text, read without privacy mode's help. */
export async function paletteProblems(page: Page): Promise<string[]> {
  const text = (await page.evaluate(`(() => { const p = document.querySelector('[data-palette]'); return p ? [...p.querySelectorAll('[role="option"], [role="group"] > div')].map((e) => e.textContent) : null; })()`)) as string[] | null;
  if (!text?.length) return ['the command palette is not open'];
  return readableFigures(text.map((t) => ({ kind: 'text', text: t, where: 'the command palette' }))).concat(text.filter((t) => /[£$€]/.test(t)).map((t) => `a currency sign in the command palette: “${t}”`));
}

// ─── Accessibility ───────────────────────────────────────────────────────────────────────────────

interface AxeViolation {
  id: string;
  impact: string | null;
  help: string;
  nodes: { target: unknown[]; failureSummary?: string }[];
}

/** What axe-core calls critical or serious. Run through the debugger, so the page's CSP stays as it is. */
export async function accessProblems(page: Page): Promise<string[]> {
  await page.evaluate(axe.source);
  // A document shown in a frame is the document's own business.
  const violations = (await page.evaluate(`axe.run(document, { resultTypes: ['violations'], iframes: false }).then((r) => r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => ({ target: n.target, failureSummary: n.failureSummary })) })))`)) as AxeViolation[];
  return violations
    .filter((v) => v.impact === 'critical' || v.impact === 'serious')
    .map((v) => {
      const shown = v.nodes.slice(0, 3).map((n) => `${n.target.flat().map(String).join(' ')}${v.id === 'color-contrast' ? ` (${/contrast of ([\d.]+)/.exec(n.failureSummary ?? '')?.[1] ?? '?'})` : ''}`);
      return `${v.impact}, ${v.id}: ${v.help} (${v.nodes.length}): ${shown.join(' | ')}`;
    });
}
