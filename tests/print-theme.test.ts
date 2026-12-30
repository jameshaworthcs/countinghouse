// A page printed from the dark theme is printed in the light one's colours: the dark ones are for the screen
// alone, or the figures of a return are white (at best pale grey) on white paper.

import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

/** The blocks of a style sheet that set a token, each with what it is inside: "@media screen", or nothing. */
function setting(css: string, token: string): { selector: string; inside: string[] }[] {
  const out: { selector: string; inside: string[] }[] = [];
  const open: string[] = [];
  let text = '';
  for (const ch of css.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (ch === '{') open.push(text.trim());
    else if (ch === ';' && text.trim().startsWith(`${token}:`)) out.push({ selector: open.at(-1)!, inside: open.slice(0, -1) });
    else if (ch === '}') open.pop();
    if ('{};'.includes(ch)) text = '';
    else text += ch;
  }
  return out;
}

it('keeps the dark theme’s colours to the screen', async () => {
  const css = await readFile(new URL('../src/web/index.css', import.meta.url), 'utf8');
  for (const token of ['--ink', '--panel', '--canvas', '--line'])
    expect(setting(css, token), token).toEqual([
      { selector: ':root', inside: [] },
      { selector: ":root[data-theme='dark']", inside: ['@media screen'] },
    ]);
});
