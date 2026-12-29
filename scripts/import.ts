// Queue files for import from the terminal: they are copied into the inbox folder, which the running
// app watches. (If the app is not running they are picked up when it next starts.)
//
//   npm run import -- ~/Downloads/statement.pdf ~/Pictures/Screenshot*.png

import { constants } from 'node:fs';
import { copyFile, mkdir, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, loadDotEnv } from '../src/server/config';
import { ACCEPTED_EXTENSIONS } from '../src/server/ingest/detect';

loadDotEnv();
const config = loadConfig();
const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!files.length) {
  console.error('Usage: npm run import -- <file> [more files…]');
  process.exit(1);
}
await mkdir(config.inboxDir, { recursive: true });
async function copyToInbox(file: string): Promise<string> {
  const { name, ext } = path.parse(file);
  for (let n = 1; ; n++) {
    const dest = path.join(config.inboxDir, n === 1 ? path.basename(file) : `${name} (${n})${ext}`);
    try {
      await copyFile(file, dest, constants.COPYFILE_EXCL);
      return dest;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

let queued = 0;
for (const f of files) {
  const ext = path.extname(f).toLowerCase();
  if (!ACCEPTED_EXTENSIONS.includes(ext)) {
    console.error(`skip ${f}: unsupported type`);
    continue;
  }
  try {
    const s = await stat(f);
    if (!s.isFile()) throw new Error('not a file');
    const dest = await copyToInbox(f);
    // Keep the file's own modified time: it is the capture date of last resort for a screenshot.
    await utimes(dest, s.atime, s.mtime);
    queued++;
    console.log(`queued ${path.basename(dest)}`);
  } catch (err) {
    console.error(`skip ${f}: ${(err as Error).message}`);
  }
}
console.log(`${queued} file(s) copied to ${config.inboxDir}. Review them on the Import page.`);
