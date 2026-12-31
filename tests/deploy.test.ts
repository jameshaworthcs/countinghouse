// Guards that keep the live data safe once development and the live service are separated.

import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { hashPassword } from '../src/server/auth';
import { loadConfig } from '../src/server/config';
import { GitCommitter } from '../src/server/git';
import { Store, type ChangeEvent } from '../src/server/store';

const stamp = '2026-01-01T00:00:00+00:00';

async function repoWithData(): Promise<{ repo: string; git: (...args: string[]) => string }> {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'finance-deploy-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('commit', '-q', '--allow-empty', '-m', 'start');
  return { repo, git };
}

describe('data auto-commits', () => {
  it('holds commits while the checkout is on another branch, then commits everything on main', async () => {
    const { repo, git } = await repoWithData();
    try {
      const store = await Store.open(path.join(repo, 'data'));
      const committer = await GitCommitter.create(path.join(repo, 'data'), () => true, 10, 'main');
      store.on('change', (e: ChangeEvent) => committer.queue(e));
      await committer.flush('data: initialise');
      git('checkout', '-q', '-b', 'feature');
      await store.setAccounts([{ id: 'current', name: 'Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }], 'account: add current');
      await committer.flush();
      expect(committer.lastError).toMatch(/branch "feature"/);
      expect(git('log', '--format=%s', 'feature').trim().split('\n')[0]).toBe('data: initialise');
      git('checkout', '-q', 'main');
      await committer.flush('data: catch up');
      expect(committer.lastError).toBeUndefined();
      expect(git('log', '--format=%s', 'main').trim().split('\n')[0]).toBe('data: catch up');
      expect(git('show', '--name-only', '--format=', 'HEAD').trim()).toBe('data/accounts.json');
    } finally {
      await rm(repo, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('commits new data files though the repository leaves data/ out, and keeps documents out when you say so', async () => {
    const { repo, git } = await repoWithData();
    try {
      const store = await Store.open(path.join(repo, 'data'));
      await (await GitCommitter.create(path.join(repo, 'data'), () => true, 10, 'main')).flush('data: initialise');
      // A code checkout that tracks its data, with a .gitignore that leaves data/ out (as the code
      // repository's does): new data files must not wait on it.
      await writeFile(path.join(repo, '.gitignore'), 'data/\n');
      git('add', '.gitignore');
      git('commit', '-q', '-m', 'ignore data');
      const committer = await GitCommitter.create(path.join(repo, 'data'), () => true, 10, 'main');
      expect(committer.tracked).toBe(true);
      // A new file (a document) in a directory the repository ignores is committed too.
      await mkdir(path.join(repo, 'data', 'documents', '2026', '10'), { recursive: true });
      await writeFile(path.join(repo, 'data', 'documents', '2026', '10', 'a.pdf'), 'one');
      await committer.flush('data: a document');
      expect(git('show', '--name-only', '--format=', 'HEAD').trim()).toBe('data/documents/2026/10/a.pdf');
      // Documents kept out of git: the next is left out, and the marker that says so is committed.
      await store.setSettings({ ...store.settings, git: { ...store.settings.git, trackDocuments: false } });
      await writeFile(path.join(repo, 'data', 'documents', '2026', '10', 'b.pdf'), 'two');
      await committer.flush();
      const last = git('show', '--name-only', '--format=', 'HEAD');
      expect(last).toMatch(/^data\/documents\/\.gitignore$/m);
      expect(last).not.toMatch(/b\.pdf/);
      expect(git('status', '--porcelain', '--ignored', '--', 'data/documents/2026/10/b.pdf')).toMatch(/b\.pdf/);
      store.stopWatching();
    } finally {
      await rm(repo, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('never commits onto a detached HEAD', async () => {
    const { repo, git } = await repoWithData();
    try {
      const store = await Store.open(path.join(repo, 'data'));
      const committer = await GitCommitter.create(path.join(repo, 'data'), () => true, 10, null);
      store.on('change', (e: ChangeEvent) => committer.queue(e));
      git('checkout', '-q', '--detach');
      await committer.flush('data: initialise');
      expect(committer.lastError).toMatch(/detached HEAD/);
      expect(git('log', '--format=%s').trim()).toBe('start');
    } finally {
      await rm(repo, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe('start-up guards', () => {
  it('requires a login for data tracked in git, even on loopback', async () => {
    const { repo } = await repoWithData();
    try {
      const config = loadConfig({ FINANCE_DATA_DIR: path.join(repo, 'data'), FINANCE_WORK_DIR: path.join(repo, '.work'), FINANCE_WATCH: '0' });
      await expect(createApp(config, { version: 'test', env: {}, inbox: false })).rejects.toThrow(/login is required/);
      const env = { FINANCE_USERNAME: 'owner', FINANCE_PASSWORD_HASH: await hashPassword('a long test password') };
      const app = await createApp(config, { version: 'test', env, inbox: false });
      await app.close();
    } finally {
      await rm(repo, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('needs the data named in production, and keeps a data repository\'s work area and inbox beside its data', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/FINANCE_DATA_DIR must be set in production/);
    const outside = loadConfig({ FINANCE_DATA_DIR: '/srv/money/data' });
    expect([outside.workDir, outside.inboxDir]).toEqual(['/srv/money/.work/data', '/srv/money/inbox']);
    // Data in the code checkout (the demo's) keeps them in the checkout, as before.
    const demo = loadConfig({ FINANCE_DATA_DIR: 'demo-data' });
    expect([path.relative(demo.projectRoot, demo.workDir), path.relative(demo.projectRoot, demo.inboxDir)]).toEqual([path.join('.work', 'demo-data'), path.join('.work', 'inbox-demo-data')]);
  });

  it('refuses data tracked in the code repository: in production it will not start, in development nothing is committed', async () => {
    const { repo, git } = await repoWithData();
    try {
      // The code checkout is the repository the data is tracked in (projectRoot = repo).
      const store = await Store.open(path.join(repo, 'data'));
      store.stopWatching();
      git('add', 'data');
      git('commit', '-q', '-m', 'data in the code repository');
      const env = { FINANCE_USERNAME: 'owner', FINANCE_PASSWORD_HASH: await hashPassword('a long test password') };
      const base = { FINANCE_DATA_DIR: path.join(repo, 'data'), FINANCE_WORK_DIR: path.join(repo, '.work'), FINANCE_WATCH: '0' };
      await expect(createApp(loadConfig({ ...base, NODE_ENV: 'production' }, repo), { version: 'test', env, inbox: false })).rejects.toThrow(/tracked in the code's own repository.*npm run init-data/);
      const app = await createApp(loadConfig(base, repo), { version: 'test', env, inbox: false });
      expect(app.ctx.git.tracked).toBe(true);
      expect(app.ctx.git.enabled).toBe(false);
      expect(app.ctx.git.lastError).toMatch(/^Data changes are not being committed/);
      await app.close();
    } finally {
      await rm(repo, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('refuses to create a missing data directory in production unless asked to', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-init-'));
    try {
      const base = { FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0', NODE_ENV: 'production' };
      await expect(createApp(loadConfig(base), { version: 'test', env: {}, inbox: false })).rejects.toThrow(/No data directory/);
      const app = await createApp(loadConfig({ ...base, FINANCE_INIT_DATA: '1' }), { version: 'test', env: {}, inbox: false });
      await app.close();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('reports the commit being served', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-health-'));
    try {
      const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
      const app = await createApp(config, { version: 'test', commit: 'abc1234', env: {}, inbox: false });
      const res = await app.app.request('http://localhost/api/health', { headers: { host: 'localhost' } });
      expect(await res.json()).toEqual({ ok: true, version: 'test', commit: 'abc1234' });
      await app.close();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

/**
 * scripts/deploy.sh over a repository of its own, with stand-ins for what touches the machine (sudo,
 * systemctl, npm, curl) and the unit in the same temporary directory. The service is healthy unless
 * its commit is listed in `broken`.
 */
async function machine() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-deploy-sh-'));
  const [repo, live, bin] = [path.join(dir, 'code'), path.join(dir, 'live'), path.join(dir, 'bin')] as const;
  const unit = path.join(dir, 'finance.service');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, FINANCE_LIVE_DIR: live, FINANCE_DATA_REPO: path.join(dir, 'data-repo'), FINANCE_UNIT: unit, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env }).trim();
  for (const d of [bin, path.join(repo, 'scripts'), path.join(repo, 'deploy')]) await mkdir(d, { recursive: true });
  const stub = async (name: string, body: string) => {
    await writeFile(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    await chmod(path.join(bin, name), 0o755);
  };
  await writeFile(path.join(dir, 'broken'), '');
  await stub('sudo', 'exec "$@"');
  await stub('systemctl', `echo "$* with $(grep -o 'Marker=.*' '${unit}')" >> '${dir}/calls'; [[ "$1" != restart ]] || ! grep -q refuse-to-start '${unit}'`);
  await stub('journalctl', 'exit 0');
  // Once, a signal while it waits to be healthy, and another every time after (`signal` names it).
  await stub('sleep', `[[ ! -f '${dir}/signal' ]] || kill -s "$(cat '${dir}/signal')" $PPID; exit 0`);
  await stub('npm', `[[ ! -f '${dir}/no-build' ]] || { rm '${dir}/no-build'; exit 1; }`);
  // Git as it is, but that it will not check out a commit listed in \`stuck\`.
  await stub('git', `if [[ -f '${dir}/stuck' && "$*" == *checkout*"$(cat '${dir}/stuck')"* ]]; then exit 1; fi; exec ${execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()} "$@"`);
  await stub('curl', `c="$(git -C '${live}' rev-parse --short HEAD)"; grep -q "$c" '${dir}/broken' || printf '{"ok":true,"commit":"%s"}' "$c"`);
  await copyFile(path.join(import.meta.dirname, '../scripts/deploy.sh'), path.join(repo, 'scripts/deploy.sh'));

  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  const template = (marker: string) => writeFile(path.join(repo, 'deploy/finance.service.in'), `[Service]\nUser=@USER@\nWorkingDirectory=@APP_DIR@\nMarker=${marker}\n`);
  const commit = async (marker: string) => {
    await template(marker);
    git('add', '-A');
    git('commit', '-q', '-m', marker);
    return git('rev-parse', '--short', 'HEAD');
  };
  const first = await commit('one');
  git('worktree', 'add', '-q', '--detach', live, first);
  await mkdir(path.join(live, 'node_modules'));
  const deploy = (ref: string, extra: NodeJS.ProcessEnv = {}) => {
    const r = spawnSync('bash', [path.join(repo, 'scripts/deploy.sh'), ref], { encoding: 'utf8', env: { ...env, ...extra } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const marker = async (file = unit) => /Marker=(.*)/.exec(await readFile(file, 'utf8'))?.[1];
  const calls = async () => (await readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n');
  const liveAt = () => execFileSync('git', ['-C', live, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', env }).trim();
  return { dir, unit, live, first, template, commit, deploy, marker, calls, liveAt };
}

describe('a deploy', () => {
  it('finds the live worktree and the data where ~/.config/finance/deploy.env says', async () => {
    const m = await machine();
    try {
      const settings = path.join(m.dir, '.config/finance/deploy.env');
      await mkdir(path.dirname(settings), { recursive: true });
      const unset = { FINANCE_LIVE_DIR: undefined, FINANCE_DATA_REPO: undefined, XDG_CONFIG_HOME: undefined };
      expect(m.deploy(m.first, unset).out).toContain(`no live worktree at ${m.dir}/dev/finance-live`);
      await writeFile(settings, `# where things went\nFINANCE_LIVE_DIR=${m.live}\nFINANCE_DATA_REPO=${m.dir}/data-repo\n`);
      expect(m.deploy(m.first, unset).code).toBe(0);
      // The last line counts without a newline after it, too.
      await writeFile(settings, `FINANCE_LIVE_DIR=${m.live}`);
      expect(m.deploy(m.first, unset).code).toBe(0);
      expect(await readFile(m.unit, 'utf8')).toContain(`WorkingDirectory=${m.live}\n`);
      // The environment wins, and nothing else can be set there.
      expect(m.deploy(m.first, { ...unset, FINANCE_LIVE_DIR: '/nowhere' }).out).toContain('no live worktree at /nowhere');
      await writeFile(settings, 'FINANCE_UNIT=/etc/passwd\n');
      const { code, out } = m.deploy(m.first, unset);
      expect([code, out]).toEqual([1, expect.stringContaining("not 'FINANCE_UNIT'")]);
    } finally {
      await rm(m.dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('installs the unit of the commit deployed, not of whatever this checkout has', async () => {
    const m = await machine();
    try {
      expect(m.deploy(m.first).code).toBe(0);
      expect(await readFile(m.unit, 'utf8')).toContain(`WorkingDirectory=${m.live}\n`);
      const second = await m.commit('two');
      await m.commit('three, not deployed');
      await m.template('half edited');
      const { code, out } = m.deploy(second);
      expect(out).toContain(`Live at ${second}`);
      expect([code, await m.marker(), await m.marker(`${m.unit}.previous`)]).toEqual([0, 'two', 'one']);
      // Back to an older commit brings its own unit back.
      expect(m.deploy(m.first).code).toBe(0);
      expect(await m.marker()).toBe('one');
      // Nothing to change: the unit is left alone, and only the restart is asked for.
      const before = (await m.calls()).length;
      expect(m.deploy(m.first).code).toBe(0);
      expect((await m.calls()).slice(before)).toEqual(['restart finance.service with Marker=one']);
    } finally {
      await rm(m.dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('puts the previous unit back, and reloads it before restarting, when the new version is not healthy or will not start', async () => {
    const m = await machine();
    try {
      expect(m.deploy(m.first).code).toBe(0);
      const sick = await m.commit('two');
      await writeFile(path.join(m.dir, 'broken'), `${sick}\n`);
      const refused = await m.commit('refuse-to-start');
      for (const [ref, marker] of [[sick, 'two'], [refused, 'refuse-to-start']] as const) {
        const before = (await m.calls()).length;
        const { code, out } = m.deploy(ref);
        expect(code, out).toBe(1);
        expect(out).toContain(`deploy of ${ref} failed and was rolled back`);
        expect([await m.marker(), m.liveAt()]).toEqual(['one', m.first]);
        expect((await m.calls()).slice(before)).toEqual([
          `daemon-reload with Marker=${marker}`,
          `enable finance.service with Marker=${marker}`,
          `restart finance.service with Marker=${marker}`,
          'daemon-reload with Marker=one',
          'restart finance.service with Marker=one',
        ]);
      }
      // A failed deploy that changed no unit has none to put back, though an old one is still beside it.
      await m.template('one');
      const same = await m.commit('one');
      await writeFile(path.join(m.dir, 'broken'), `${same}\n`);
      const before = (await m.calls()).length;
      expect(m.deploy(same).code).toBe(1);
      expect((await m.calls()).slice(before)).toEqual(['restart finance.service with Marker=one', 'restart finance.service with Marker=one']);
    } finally {
      await rm(m.dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe('a deploy stopped part-way', () => {
  it('rolls back on Ctrl-C, a closed terminal or a kill while it waits, and goes on though they come again', async () => {
    const m = await machine();
    try {
      expect(m.deploy(m.first).code).toBe(0);
      const sick = await m.commit('two');
      await writeFile(path.join(m.dir, 'broken'), `${sick}\n`);
      for (const signal of ['INT', 'HUP', 'TERM']) {
        await writeFile(path.join(m.dir, 'signal'), signal);
        const before = (await m.calls()).length;
        const { code, out } = m.deploy(sick);
        expect([code, out], signal).toEqual([1, expect.stringContaining(`Interrupted; rolling back to ${m.first}`)]);
        expect(out).toContain(`deploy of ${sick} failed and was rolled back`);
        expect([await m.marker(), m.liveAt()], signal).toEqual(['one', m.first]);
        expect((await m.calls()).slice(before).slice(-2), signal).toEqual(['daemon-reload with Marker=one', 'restart finance.service with Marker=one']);
      }
    } finally {
      await rm(m.dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('puts the unit back first, even when the old commit cannot be checked out', async () => {
    const m = await machine();
    try {
      expect(m.deploy(m.first).code).toBe(0);
      const sick = await m.commit('two');
      await writeFile(path.join(m.dir, 'broken'), `${sick}\n`);
      await writeFile(path.join(m.dir, 'stuck'), execFileSync('git', ['-C', m.live, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
      const { code, out } = m.deploy(sick);
      expect([code, await m.marker(), m.liveAt()]).toEqual([1, 'one', sick]);
      expect(out).toMatch(/warning: .* could not be put back to [0-9a-f]{40}; do it by hand/);
      expect(out.indexOf('Restoring the previous')).toBeLessThan(out.indexOf('could not be put back'));
      expect((await m.calls()).at(-1)).toBe('restart finance.service with Marker=one');
    } finally {
      await rm(m.dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('leaves the service alone when it fails before touching it', async () => {
    const m = await machine();
    try {
      expect(m.deploy(m.first).code).toBe(0);
      const next = await m.commit('two');
      const before = await m.calls();
      await writeFile(path.join(m.dir, 'no-build'), '');
      const { code, out } = m.deploy(next);
      expect(code).toBe(1);
      expect(out).toContain('The build failed; rolling back');
      expect(out).toContain(`deploy of ${next} failed; the live site is unchanged`);
      expect([await m.marker(), m.liveAt(), await m.calls()]).toEqual(['one', m.first, before]);
    } finally {
      await rm(m.dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe('the systemd unit', () => {
  it('hides the login session and Docker, filters system calls and has ceilings', async () => {
    const unit = await readFile(path.join(import.meta.dirname, '../deploy/finance.service.in'), 'utf8');
    for (const line of ['InaccessiblePaths=-/run/docker.sock', 'InaccessiblePaths=-/run/user', 'SystemCallFilter=@system-service', 'SystemCallErrorNumber=EPERM', 'NoNewPrivileges=true', 'ProtectSystem=strict', 'LimitCORE=0']) expect(unit.split('\n')).toContain(line);
    expect(unit).toMatch(/^MemoryMax=\dG$/m);
    expect(Number(/^TasksMax=(\d+)$/m.exec(unit)![1])).toBeGreaterThanOrEqual(128);
  });
});
