// Suggesting categories and set-aside decisions stays on the owner's own machines until they allow an
// outside provider for that very task, and approve where it sends (docs/ARCHITECTURE.md, "Models per
// task"): both, asked again before every question. Scripted models only; every name and amount is
// invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scripted, scriptedMeta, type ScriptedProvider } from '../eval/scripted';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { suggestEarmarks } from '../src/server/earmark-suggest';
import { ModelRegistry } from '../src/server/models/registry';
import { isFallbackEligibleError, ModelRuntime } from '../src/server/models/runtime';
import { DestinationNotApprovedError, ExternalNotAllowedError, ProviderUnavailableError } from '../src/server/models/types';
import { suggestCategories } from '../src/server/suggest';
import { SettingsSchema, type Earmarks, type Settings, type Transaction } from '../src/shared/schema';
import { fallbackTargetFor, providerFitsTask, resolveTask, TaskChoiceSchema, TASK_KINDS, TASKS, type TaskChoiceInput } from '../src/shared/tasks';

const BOTH = ['suggest-categories', 'suggest-earmarks'] as const;
const CLOUD = 'origin:https://cloud.example';
const local = scriptedMeta({ id: 'inference', label: 'Local model (this machine)', capabilities: { reasoning: 'toggle' } });
const outside = scriptedMeta({ id: 'cloud', label: 'Example cloud', locality: 'external', destination: 'Example cloud' });
const settings = (task: (typeof BOTH)[number], choice: TaskChoiceInput, allowedDestinations: string[]): Pick<Settings, 'models'> => ({ models: { tasks: { [task]: choice }, allowedDestinations } });
const summaries = [local, outside].map((meta) => ({ meta, models: [{ id: 'script', label: 'Script' }] }));

describe('the opt-in', () => {
  it('is only for the two tasks, off unless set, and never on by default', () => {
    expect(TASK_KINDS.filter((t) => TASKS[t].localByDefault)).toEqual([...BOTH]);
    for (const t of BOTH) {
      expect(TASKS[t].default.engine).toBe('inference');
      expect(resolveTask(t, SettingsSchema.parse({}).models.tasks, summaries)).toMatchObject({ engine: 'inference', fallback: false });
    }
    expect(TaskChoiceSchema.parse({ engine: 'cloud' }).allowExternal).toBeUndefined();
    expect(TaskChoiceSchema.parse({ engine: 'cloud', allowExternal: true }).allowExternal).toBe(true);
    expect(SettingsSchema.parse({ models: { tasks: { 'suggest-categories': { allowExternal: true } } } }).models.tasks['suggest-categories']).toEqual({ allowExternal: true });
  });

  it('an outside provider needs it and its destination approved: neither alone will do', () => {
    const models = new ModelRuntime(new ModelRegistry([scripted(local, () => null), scripted(outside, () => null)]));
    for (const task of BOTH) {
      const may = (choice: TaskChoiceInput, approved: string[]) => () => models.assertAuthorized('cloud', task, settings(task, choice, approved));
      expect(may({ engine: 'cloud' }, [])).toThrow(ExternalNotAllowedError);
      expect(may({ engine: 'cloud' }, [CLOUD])).toThrow(ExternalNotAllowedError);
      expect(may({ engine: 'cloud', allowExternal: false }, [CLOUD])).toThrow(/stays on your own machines unless you allow an outside provider for this task/);
      expect(may({ engine: 'cloud', allowExternal: true }, [])).toThrow(DestinationNotApprovedError);
      expect(may({ engine: 'cloud', allowExternal: true }, [CLOUD])).not.toThrow();
      // The local one needs neither.
      expect(() => models.assertAuthorized('inference', task, settings(task, {}, []))).not.toThrow();
      // Allowed for the other task is not allowed for this one.
      const other = BOTH.find((t) => t !== task)!;
      expect(() => models.assertAuthorized('cloud', task, settings(other, { engine: 'cloud', allowExternal: true }, [CLOUD]))).toThrow(ExternalNotAllowedError);
    }
    // No other task asks for it, and nothing stands in for a refusal.
    expect(() => models.assertAuthorized('cloud', 'label-imports', { models: { tasks: {}, allowedDestinations: [CLOUD] } })).not.toThrow();
    expect(isFallbackEligibleError(new ExternalNotAllowedError('Suggest categories', outside))).toBe(false);
  });

  it('decides what is picked and what may stand in', () => {
    for (const t of BOTH) {
      expect(providerFitsTask(outside, t)).toBe(false);
      expect(providerFitsTask(outside, t, { allowExternal: true })).toBe(true);
      expect(resolveTask(t, { [t]: { engine: 'cloud', model: 'script' } }, summaries).engine).toBe('inference');
      expect(resolveTask(t, { [t]: { engine: 'cloud', model: 'script', allowExternal: true } }, summaries)).toMatchObject({ engine: 'cloud', model: 'script' });
      const fallback = { engine: 'cloud', model: 'script' };
      expect(fallbackTargetFor(t, 'inference', { fallback }, summaries)).toBeNull();
      expect(fallbackTargetFor(t, 'inference', { fallback })).toBeNull();
      expect(fallbackTargetFor(t, 'inference', { fallback, allowExternal: true }, summaries)).toEqual(fallback);
      // The older yes/no fallback meant Claude: never for these.
      expect(fallbackTargetFor(t, 'inference', { fallback: true, allowExternal: true }, summaries)).toBeNull();
    }
  });
});

describe('running a suggestion', () => {
  let dir: string;
  let app: App;
  const stamp = '2026-09-12T10:00:00.000Z';
  const row = (id: string, date: string, description: string, extra: Partial<Transaction> = {}): Transaction => ({ id, accountId: 'current', date, amount: -4.2, currency: 'GBP', description, source: {}, ...extra });
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'ch-optin-'));
    app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    const { store } = app.ctx;
    await store.setAccounts([{ id: 'current', name: 'Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }]);
    await store.addTransactions([row('tx_00000000000000a1', '2026-09-03', 'CORNER STORE 123'), row('tx_00000000000000a2', '2026-09-02', 'PAPER LANTERN 9'), row('tx_00000000000000a3', '2026-09-01', 'BLUE KETTLE 4')], 'test: payments');
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const yes = { category: 'groceries', confidence: 'high' };
  const set = (choice: TaskChoiceInput, allowedDestinations: string[], task: (typeof BOTH)[number] = 'suggest-categories') => app.ctx.store.setSettings({ ...app.ctx.store.settings, ...settings(task, choice, allowedDestinations) });
  const run = (...providers: ScriptedProvider[]) => suggestCategories(app.ctx.store, app.ctx.config, app.ctx.proposals, { sessions: app.ctx.sessions, models: new ModelRuntime(new ModelRegistry(providers)) });

  it('by default runs on the local model, and says so by name', async () => {
    const [here, there] = [scripted(local, () => yes), scripted(outside, () => yes)];
    const r = await run(here, there);
    expect(r).toMatchObject({ asked: 3, suggested: 3 });
    expect([here.seen.length, there.seen.length]).toEqual([3, 0]);
    const { proposal } = await app.ctx.proposals.get(r.proposalId!);
    expect(proposal.summary).toMatch(/^Suggested by Local model \(this machine\) \/ fast-chat, /);
    expect(proposal.changes[0]!.why).toBe('Suggested by Local model (this machine) / fast-chat: it read “CORNER STORE 123” as Groceries, with high confidence. Nothing your rules, the merchant list or the bank said placed it.');
  });

  it('an outside one picked without the opt-in is refused, saying why; the local one does not quietly take its place', async () => {
    const [here, there] = [scripted(local, () => yes), scripted(outside, () => yes)];
    await set({ engine: 'cloud', model: 'script' }, [CLOUD]);
    await expect(run(here, there)).rejects.toThrow(/stays on your own machines unless you allow an outside provider for this task.*Example cloud sends what it reads to Example cloud, so nothing was sent/);
    await set({ engine: 'cloud', model: 'script', allowExternal: true }, []);
    await expect(run(here, there)).rejects.toThrow(/Example cloud.*is not enabled/);
    expect([here.seen.length, there.seen.length]).toEqual([0, 0]);
  });

  it('with both, it runs there, and the proposal names it, not a local model', async () => {
    const there = scripted(outside, () => yes);
    await set({ engine: 'cloud', model: 'script', allowExternal: true }, [CLOUD]);
    const r = await run(scripted(local, () => yes), there);
    expect(there.seen).toHaveLength(3);
    const { proposal } = await app.ctx.proposals.get(r.proposalId!);
    expect(proposal.provenance).toMatchObject({ engine: 'cloud', model: 'script' });
    expect(JSON.stringify(proposal)).toContain('Suggested by Example cloud / script');
    expect(JSON.stringify(proposal)).not.toMatch(/local model/i);
  });

  for (const [what, choice, approved] of [
    ['the opt-in', { engine: 'cloud', model: 'script' }, [CLOUD]],
    ['its destination’s approval', { engine: 'cloud', model: 'script', allowExternal: true }, []],
    // Still allowed, and still approved: the task is simply the local model's again.
    ['the task', { engine: 'inference', allowExternal: true }, [CLOUD]],
  ] as [string, TaskChoiceInput, string[]][]) {
    it(`${what} taken back while it runs: the next question is not sent, and what it found is still proposed`, async () => {
      await set({ engine: 'cloud', model: 'script', allowExternal: true }, [CLOUD]);
      const there = scripted(outside, async () => {
        await set(choice, approved);
        return yes;
      });
      const here = scripted(local, () => yes);
      const r = await run(here, there);
      expect(r).toMatchObject({ asked: 1, suggested: 1, stopped: expect.stringMatching(/stays on your own machines|is not enabled|is no longer chosen for this task/) as string });
      expect([here.seen.length, there.seen.length]).toEqual([0, 1]);
    });
  }

  it('an outside stand-in without the opt-in gets nothing, and the run says why it stopped', async () => {
    const down = scripted(local, (_r, n) => (n === 2 ? Promise.reject(new ProviderUnavailableError('It is down.')) : yes));
    const there = scripted(outside, () => yes);
    await set({ fallback: { engine: 'cloud', model: 'script' } }, [CLOUD]);
    const r = await run(down, there);
    expect(r).toMatchObject({ asked: 1, suggested: 1, stopped: expect.stringMatching(/^It is down\. Example cloud did not stand in\. Suggest categories: this stays on your own machines/) as string });
    expect(there.seen).toEqual([]);
  });

  it('one allowed for the task and not approved, or not there, gets nothing either, and the run says which', async () => {
    const down = () => scripted(local, () => Promise.reject(new ProviderUnavailableError('It is down.')));
    const there = scripted(outside, () => yes);
    await set({ fallback: { engine: 'cloud', model: 'script' }, allowExternal: true }, []);
    expect(await run(down(), there)).toMatchObject({ asked: 0, stopped: expect.stringMatching(/^It is down\. Example cloud did not stand in\. .*Example cloud.* is not enabled\. Allow it in Settings/) as string });
    await set({ fallback: { engine: 'cloud', model: 'script' }, allowExternal: true }, [CLOUD]);
    there.status = () => Promise.resolve({ available: false, detail: 'no key is set' });
    expect(await run(down(), there)).toMatchObject({ asked: 0, stopped: 'It is down. Example cloud did not stand in. It is not available: no key is set' });
    expect(there.seen).toEqual([]);
    // None chosen: only why it stopped.
    await set({}, [CLOUD]);
    expect(await run(down(), there)).toMatchObject({ asked: 0, stopped: 'It is down.' });
  });

  it('allowed and approved, it goes on where the first stopped, as a session of its own, and both are named', async () => {
    const down = scripted(local, (_r, n) => (n === 2 ? Promise.reject(new ProviderUnavailableError('It is down.')) : yes));
    const there = scripted(outside, () => yes);
    await set({ fallback: { engine: 'cloud', model: 'script' }, allowExternal: true }, [CLOUD]);
    const r = await run(down, there);
    expect(r).toMatchObject({ asked: 3, suggested: 3 });
    expect(there.seen.map((x) => /"([^"]+)"/.exec(x.prompt)![1])).toEqual(['PAPER LANTERN 9', 'BLUE KETTLE 4']);
    const { proposal } = await app.ctx.proposals.get(r.proposalId!);
    expect(proposal.summary).toMatch(/^Suggested by Local model \(this machine\) \/ fast-chat and Example cloud \/ script, /);
    expect(proposal.changes.map((c) => c.why.split(':')[0])).toEqual(['Suggested by Local model (this machine) / fast-chat', 'Suggested by Example cloud / script', 'Suggested by Example cloud / script']);
    const made = app.ctx.sessions.list().filter((s) => s.jobKind === 'suggest-categories');
    const second = made.find((s) => s.engine === 'cloud')!;
    expect(second).toMatchObject({ status: 'succeeded', fallbackReason: 'It is down.', fallbackOf: made.find((s) => s.engine === 'inference')!.id });
    expect(made.find((s) => s.engine === 'inference')!.status).toBe('failed');
  });

  it('set-aside decisions keep the same rules, and name who suggested', async () => {
    const { store } = app.ctx;
    await store.setAccounts([...store.accounts, { id: 'saver', name: 'Saver', type: 'savings', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }]);
    await store.addTransactions(
      [
        row('tx_00000000000000b1', '2026-09-20', 'EXAMPLE GRANT', { amount: 600 }),
        row('tx_00000000000000b2', '2026-09-26', 'SAVING', { amount: -1000, transferGroup: 'tg_1', counterpartyAccountId: 'saver', category: 'savings-transfer' }),
        row('tx_00000000000000b3', '2026-09-26', 'SAVING', { accountId: 'saver', amount: 1000, transferGroup: 'tg_1', counterpartyAccountId: 'current', category: 'savings-transfer' }),
      ],
      'test: a pot',
    );
    const pot: Earmarks = { everyday: ['current'], setAside: ['saver'], pots: [{ id: 'grant', name: 'Grant money', start: '2026-09-01', opening: 0, rules: [{ id: 'grant', name: 'Grant', effect: 'source', text: { field: 'description', op: 'contains', value: 'EXAMPLE GRANT', caseSensitive: false }, direction: 'in' }], checks: [] }], decisions: {}, updatedAt: stamp };
    await store.setEarmarks(pot);
    await store.setSettings({ ...store.settings, agents: { ...store.settings.agents, earmarkSuggest: true } });
    const decide = { choice: 'as-suggested', reason: 'The pot held less than that.', confidence: 'high' };
    const go = (...providers: ScriptedProvider[]) => suggestEarmarks(store, app.ctx.analytics, app.ctx.config, app.ctx.proposals, { models: new ModelRuntime(new ModelRegistry(providers)) });
    const [here, there] = [scripted(local, () => decide), scripted(outside, () => decide)];
    await set({ engine: 'cloud', model: 'script' }, [CLOUD], 'suggest-earmarks');
    await expect(go(here, there)).rejects.toThrow(/stays on your own machines/);
    await set({ engine: 'cloud', model: 'script', allowExternal: true }, [CLOUD], 'suggest-earmarks');
    const r = await go(here, there);
    expect(r).toMatchObject({ asked: 1, suggested: 1 });
    expect([here.seen.length, there.seen.length]).toEqual([0, 1]);
    const { proposal } = await app.ctx.proposals.get(r.proposalId!);
    expect(proposal.changes[0]!.why).toBe('The pot held less than that. (Suggested by Example cloud / script, with high confidence.)');
    expect(JSON.stringify(proposal)).not.toMatch(/local model/i);
  });

  it('Settings takes an outside provider for them only with the opt-in, and says what is missing', async () => {
    const put = (choice: TaskChoiceInput) => app.app.request('http://localhost/api/settings', { method: 'PUT', headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify({ ...app.ctx.store.settings, models: { tasks: { 'suggest-categories': choice }, allowedDestinations: ['Anthropic'] } }) });
    for (const choice of [{ engine: 'claude-cli', model: 'sonnet' }, { fallback: { engine: 'claude-cli', model: 'sonnet' } }]) {
      const refused = await put(choice);
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toMatch(/stays on your own machines unless you allow an outside provider for it/);
      const taken = await put({ ...choice, allowExternal: true });
      expect(taken.status).toBe(200);
    }
    expect(app.ctx.store.settings.models.tasks['suggest-categories']).toMatchObject({ allowExternal: true });
  });
});
