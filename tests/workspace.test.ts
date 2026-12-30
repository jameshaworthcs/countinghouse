// A new workspace (t3.json, scripts/workspace-setup.sh): what it runs, and that nothing started from a git
// hook acts on the repository the hook ran in.

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('workspace setup', () => {
  /** The script in a checkout of its own, with an npm that notes how it was called and the GIT_ variables it saw. */
  function setup(prepare: (dir: string) => void = () => {}) {
    const dir = path.join(tmp, 'checkout');
    const bin = path.join(tmp, 'bin');
    mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    mkdirSync(bin);
    copyFileSync(path.join(ROOT, 'scripts/workspace-setup.sh'), path.join(dir, 'scripts/workspace-setup.sh'));
    const log = path.join(tmp, 'npm.log');
    writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\n{ pwd; echo "$@"; env | grep '^GIT_'; } > "${log}"\nexit 0\n`);
    chmodSync(path.join(bin, 'npm'), 0o755);
    prepare(dir);
    const r = spawnSync('bash', [path.join(dir, 'scripts/workspace-setup.sh')], {
      cwd: tmp,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_DIR: path.join(tmp, 'elsewhere.git'), GIT_INDEX_FILE: 'index', GIT_WORK_TREE: tmp },
    });
    return { dir, code: r.status, err: r.stderr, npm: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : undefined };
  }

  it('installs the checkout’s own dependencies, with none of a git hook’s variables', () => {
    const { dir, code, npm } = setup();
    expect(code).toBe(0);
    expect(npm).toEqual([dir, 'ci --no-audit --no-fund']);
  });

  it('refuses a node_modules that is a link, and leaves what it points to', () => {
    const other = path.join(tmp, 'other');
    mkdirSync(other);
    writeFileSync(path.join(other, 'kept'), '');
    const { code, err, npm } = setup((dir) => symlinkSync(other, path.join(dir, 'node_modules')));
    expect(code).toBe(1);
    expect(err).toMatch(/node_modules is a link/);
    expect(npm).toBeUndefined();
    expect(existsSync(path.join(other, 'kept'))).toBe(true);
  });

  it('is run before the agent starts, in a worktree of its own', () => {
    const t3 = JSON.parse(readFileSync(path.join(ROOT, 't3.json'), 'utf8')) as { defaultThreadEnvMode: string; scripts: object[] };
    expect(t3.defaultThreadEnvMode).toBe('worktree');
    expect(t3.scripts).toEqual([expect.objectContaining({ command: 'bash scripts/workspace-setup.sh', runOnWorktreeCreate: true, async: false })]);
  });
});

it('tests started from a git hook do not act on its repository', async () => {
  const hooked = path.join(tmp, 'hooked');
  execFileSync('git', ['init', '-q', hooked]);
  const config = readFileSync(path.join(hooked, '.git', 'config'), 'utf8');
  vi.stubEnv('GIT_DIR', path.join(hooked, '.git'));
  vi.stubEnv('GIT_INDEX_FILE', path.join(hooked, '.git', 'index'));
  vi.resetModules();
  await import('../vitest.config');
  expect(Object.keys(process.env).filter((k) => k.startsWith('GIT_'))).toEqual([]);
  // What once turned a repository bare: a test making one of its own.
  execFileSync('git', ['init', '-q', '--bare', path.join(tmp, 'made.git')]);
  expect(existsSync(path.join(tmp, 'made.git', 'HEAD'))).toBe(true);
  expect(readFileSync(path.join(hooked, '.git', 'config'), 'utf8')).toBe(config);
});
