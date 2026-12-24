// What the Ask page says of a figure in an answer (src/web/pages/Ask.tsx): computed by the app, projected by
// it, or the model's own, and never one for another. Server-rendered, no browser; invented figures.

import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { AskFigure } from '../src/shared/ask';

// Tests are type-checked without JSX, so the component comes in by a path the checker does not follow.
const file = '../src/web/pages/Ask.tsx';
const { AnswerFigures } = (await import(/* @vite-ignore */ file)) as Record<string, ComponentType<{ figures: AskFigure[] }>>;

const html = (f: Partial<AskFigure>) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(AnswerFigures!, { figures: [{ label: 'Net worth in five years (projected)', value: '£612,345', step: 2, computed: false, ...f }] })));
const text = (s: string) => s.replace(/<[^>]+>/g, '');
/** What privacy mode leaves readable: everything outside `.sensitive`. */
const readable = (s: string) => text(s.replace(/<span class="[^"]*\bsensitive\b[^"]*">.*?<\/span><\/span>/g, '▒'));

describe('where a figure is from', () => {
  it('a projected one is the app’s projection, resting on assumptions, with where to check it', () => {
    const shown = html({ projected: true, href: '/projections' });
    expect(text(shown)).toContain('projected by the app’s model: it rests on assumptions (step 2) · check it');
    expect(text(shown)).not.toMatch(/not in what the app gave it|computed by the app/);
    expect(shown).toContain('href="/projections"');
    // No status colour: it is neither wrong nor a warning.
    expect(shown).not.toContain('text-warn-ink');
  });

  it('a computed one, and the model’s own, are as they were', () => {
    expect(text(html({ computed: true, href: '/accounts' }))).toContain('computed by the app (step 2) · check it');
    const own = html({});
    expect(text(own)).toContain('the model’s figure: not in what the app gave it');
    expect(own).toContain('text-warn-ink');
    expect(own).not.toContain('<a ');
  });

  it('its amount and what it is are hidden in privacy mode, whichever it is', () => {
    for (const f of [{ projected: true as const }, { computed: true }, {}]) {
      const left = readable(html({ ...f, href: '/projections' }));
      expect(left).not.toMatch(/612|£|Net worth/);
      expect(left).toMatch(/projected by|computed by|the model’s figure/);
    }
  });
});
