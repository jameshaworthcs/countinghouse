// The invented demo data (scripts/demo-data.ts), made fresh in a throwaway directory: what the
// harnesses for Ask, the month in review and suggestions run on (docs/AGENTS.md, "Evaluations"). Real
// data is never opened here, so nothing about anyone can reach a model being tried, or a result file.

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Analytics } from '../src/server/analytics';
import { loadConfig, PROJECT_ROOT, type Config } from '../src/server/config';
import { Store } from '../src/server/store';

export interface Demo {
  /** The throwaway directory: `data/` and `work/` are in it. */
  dir: string;
  store: Store;
  analytics: Analytics;
  config: Config;
  close(): Promise<void>;
}

export async function openDemo(): Promise<Demo> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-demo-eval-'));
  // The script keeps the demo's own work area under .work/, by the data directory's name.
  const name = `data-${path.basename(dir)}`;
  const data = path.join(dir, name);
  const made = path.join(PROJECT_ROOT, '.work', name);
  const clear = async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    await rm(made, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    await promisify(execFile)(process.execPath, ['--import', 'tsx', path.join('scripts', 'demo-data.ts'), '--force', `--dir=${data}`], { cwd: PROJECT_ROOT });
    const store = await Store.open(data);
    const config = loadConfig({ FINANCE_DATA_DIR: data, FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    return {
      dir,
      store,
      analytics: new Analytics(store),
      config,
      close: async () => {
        store.stopWatching();
        await clear();
      },
    };
  } catch (err) {
    await clear();
    throw err;
  }
}
