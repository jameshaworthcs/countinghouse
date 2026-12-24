// What the browser downloads (npm run build): never Zod, which only the server checks data with, and
// not the import review's rarer editors, nor the drawing of a proposal, until a page needs them.

import path from 'node:path';
import { build, type Rolldown } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';

type Chunk = Rolldown.OutputChunk;
let chunks: Chunk[];
const holding = (file: string) => chunks.filter((c) => c.moduleIds.some((id) => id.replaceAll('\\', '/').endsWith(file)));
/** A chunk and everything it brings with it at once (not what it loads later). */
function withImports(c: Chunk, seen = new Set<string>()): Set<string> {
  if (seen.has(c.fileName)) return seen;
  seen.add(c.fileName);
  for (const f of c.imports) withImports(chunks.find((x) => x.fileName === f)!, seen);
  return seen;
}

beforeAll(async () => {
  const root = path.resolve(import.meta.dirname, '..');
  // The app's own build, kept in memory.
  const result = await build({ root: path.join(root, 'src/web'), configFile: path.join(root, 'vite.config.ts'), logLevel: 'error', build: { write: false, sourcemap: false, minify: false } });
  const outputs = Array.isArray(result) ? result : [result as Rolldown.RolldownOutput];
  chunks = outputs.flatMap((o) => o.output).filter((o): o is Chunk => o.type === 'chunk');
}, 120_000);

describe('the web app’s bundle', () => {
  it('has no Zod in it, nor a file that is built on it', () => {
    expect(chunks.length).toBeGreaterThan(20);
    const ids = chunks.flatMap((c) => c.moduleIds.map((id) => id.replaceAll('\\', '/')));
    expect(ids.filter((id) => /\/node_modules\/zod\//.test(id) || /\/src\/shared\/(?:schema|tasks|providers)\.ts$/.test(id))).toEqual([]);
    expect(ids.some((id) => id.endsWith('/src/shared/enums.ts'))).toBe(true);
    for (const c of chunks) expect(c.code, c.fileName).not.toMatch(/\bZodError\b|\b_zod\b/);
  });

  it('starts without the proposals’ drawing or the command palette', () => {
    const entry = chunks.find((c) => c.isEntry)!;
    const first = withImports(entry);
    for (const file of ['/components/Proposals.tsx', '/components/CommandPalette.tsx']) {
      const [chunk, ...rest] = holding(file);
      expect(rest, file).toEqual([]);
      expect(first.has(chunk!.fileName), file).toBe(false);
    }
  });

  it('opens an import without the editors few documents need', () => {
    const [review] = holding('/pages/Review.tsx');
    const first = withImports(review!);
    for (const file of ['/components/CsvMapping.tsx', '/review/PayslipEditor.tsx', '/review/HmrcEditor.tsx', '/review/AgreementsEditor.tsx']) {
      const [chunk] = holding(file);
      expect(chunk, file).toBeDefined();
      expect(first.has(chunk!.fileName), file).toBe(false);
    }
  });
});
