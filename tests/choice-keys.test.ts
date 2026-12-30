// Only the current choice should be in the page's Tab order, even in a long row of tabs.
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

const path = '../src/web/components/ui';
const { Tabs, Segmented } = (await import(/* @vite-ignore */ path)) as Record<string, ComponentType<Record<string, unknown>>>;
const choices = ['One', 'Two', 'Three'].map((label) => ({ value: label, label }));

for (const [role, Control] of [['tab', Tabs!], ['radio', Segmented!]] as const) {
  const stops = (value: string) => {
    const html = renderToStaticMarkup(createElement(Control, { value, tabs: choices, options: choices, onChange: () => undefined }));
    return [...html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)]
      .filter(([, attrs]) => attrs!.includes(`role="${role}"`) && !/tabindex="-1"/i.test(attrs!))
      .map(([, , label]) => label);
  };

  it(`puts only the selected ${role} in the Tab order`, () => {
    expect(stops('Two')).toEqual(['Two']);
    expect(stops('Three')).toEqual(['Three']);
  });

  it(`keeps the first ${role} reachable when the current choice is absent`, () => {
    expect(stops('')).toEqual(['One']);
  });
}
