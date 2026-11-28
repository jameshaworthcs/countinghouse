// Phase 1 tests: open provider schemas, format v12 migration, CLI environment allow-list,
// ACP base64 transcript sanitization, model label shortening, and local-import reread fix.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JobRecordSchema } from '../src/server/agents/jobs';
import { loadConfig } from '../src/server/config';
import { sha256 } from '../src/server/fsutil';
import { documentId } from '../src/server/ids';
import { ImportService } from '../src/server/ingest/service';
import { shortModel } from '../src/server/ingest/verify';
import { WorkArea } from '../src/server/ingest/workarea';
import { migrateProviderSettings, runMigrations } from '../src/server/migrations';
import { cliEnv } from '../src/server/models/env';
import { sanitiseEvent } from '../src/server/sessions';
import { FORMAT_VERSION, Store } from '../src/server/store';
import { isDeterministicEngine, isModelEngine, isValidProviderId, ProviderIdSchema } from '../src/shared/providers';
import { ExtractionSchema, ImportRecordSchema, ProvenanceSchema, ReceiptSchema, SettingsSchema, type ImportRecord } from '../src/shared/schema';
import { resolveFallbackTarget, resolveInstitutionOverrides, resolveTask } from '../src/shared/tasks';

describe('open provider identifiers and schemas', () => {
  it('validates provider slugs and distinguishes deterministic parsers from model providers', () => {
    expect(isValidProviderId('antigravity')).toBe(true);
    expect(isValidProviderId('claude-cli')).toBe(true);
    expect(isValidProviderId('openrouter-1')).toBe(true);
    for (const bad of ['csv', 'ofx', 'ocr', 'off', 'auto', 'manual', 'BadUpper', 'has_underscore', '-leading']) {
      expect(isValidProviderId(bad)).toBe(false);
    }
    expect(isModelEngine('inference')).toBe(true);
    expect(isModelEngine('claude-cli')).toBe(true);
    expect(isModelEngine('antigravity')).toBe(true);
    expect(isModelEngine('openrouter')).toBe(true);
    for (const nonModel of ['csv', 'ofx', 'qif', 'santander-txt', 'govuk', 'payslip', 'ocr', 'manual', 'off', 'auto', undefined]) {
      expect(isModelEngine(nonModel)).toBe(false);
    }
    expect(isDeterministicEngine('csv')).toBe(true);
    expect(isDeterministicEngine('ofx')).toBe(true);
    expect(isDeterministicEngine('ocr')).toBe(false);
    expect(isDeterministicEngine('inference')).toBe(false);
    expect(isDeterministicEngine('antigravity')).toBe(false);
  });

  it('accepts open provider ids across Provenance, Receipt, ImportRecord, JobRecord and Settings', () => {
    expect(ProviderIdSchema.parse('antigravity')).toBe('antigravity');
    expect(ProvenanceSchema.parse({ setBy: 'agent', engine: 'antigravity', model: 'gemini-4-neon' }).engine).toBe('antigravity');
    expect(
      ReceiptSchema.parse({
        id: 'rct_0123456789abcdef',
        transactionId: 'tx_0123456789abcdef',
        document: { id: 'doc_0123456789abcdef', sha256: 'a'.repeat(64), fileName: 'r.png', mediaType: 'image/png', size: 10 },
        status: 'read',
        reading: { engine: 'antigravity', model: 'gemini-4-neon', promptVersion: 'receipt-2', at: '2026-10-01T12:00:00Z', lines: [] },
        createdAt: '2026-10-01T12:00:00Z',
        updatedAt: '2026-10-01T12:00:00Z',
      }).reading?.engine,
    ).toBe('antigravity');
    expect(
      ImportRecordSchema.parse({
        id: 'imp_20261001_120000_abcd',
        status: 'review',
        createdAt: '2026-10-01T12:00:00Z',
        updatedAt: '2026-10-01T12:00:00Z',
        document: { id: 'doc_0123456789abcdef', sha256: 'a'.repeat(64), fileName: 's.pdf', mediaType: 'application/pdf', size: 10 },
        extraction: { engine: 'antigravity', model: 'gemini-4-neon', warnings: [] },
      }).extraction.engine,
    ).toBe('antigravity');
    expect(
      JobRecordSchema.parse({
        id: 'job_test',
        kind: 'label-imports',
        label: 'Name 1 import',
        params: {},
        status: 'succeeded',
        trigger: 'owner',
        privacy: 'personal',
        promptVersion: 'label-imports-2',
        createdAt: '2026-10-01T12:00:00Z',
        engine: 'antigravity',
      }).engine,
    ).toBe('antigravity');
    const settings = SettingsSchema.parse({
      models: {
        allowedDestinations: ['Anthropic', 'Google (Antigravity)'],
        tasks: {
          'read-document': {
            engine: 'antigravity',
            model: 'gemini-4-neon',
            fallback: { engine: 'claude-cli', model: 'sonnet', effort: 'high' },
            overrides: [{ institutions: ['ns-and-i'], engine: 'antigravity', model: 'gemini-4-neon', effort: 'high' }],
          },
        },
      },
    });
    expect(settings.models.allowedDestinations).toEqual(['Anthropic', 'Google (Antigravity)']);
    expect(settings.models.tasks['read-document']?.engine).toBe('antigravity');
  });

  it('resolves both legacy and v12 structured fallback and institution overrides', () => {
    expect(resolveFallbackTarget('read-document', { fallback: true })).toEqual({ engine: 'claude-cli', model: 'sonnet', effort: 'high' });
    expect(resolveFallbackTarget('read-document', { fallback: false })).toBeNull();
    expect(resolveFallbackTarget('read-document', { fallback: null })).toBeNull();
    expect(resolveFallbackTarget('read-document', { fallback: { engine: 'antigravity', model: 'gemini-4-neon', effort: 'medium' } })).toEqual({
      engine: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'medium',
    });
    expect(resolveTask('read-document', { 'read-document': { engine: 'inference', fallback: { engine: 'antigravity', model: 'gemini-4-neon' } } }).fallback).toBe(true);

    // Omitted overrides keeps default NS&I override; explicit [] clears it.
    expect(resolveInstitutionOverrides('read-document', {})).toEqual([{ institutions: ['ns-and-i'], engine: 'claude-cli', model: 'sonnet', effort: 'high' }]);
    expect(resolveInstitutionOverrides('read-document', { overrides: [] })).toEqual([]);
    expect(resolveTask('read-document', { 'read-document': { overrides: [] } }).claudeFor).toEqual([]);
    expect(resolveTask('read-document', { 'read-document': { overrides: [{ institutions: ['ns-and-i', 'barclays'], engine: 'antigravity', model: 'gemini-4-neon' }] } }).claudeFor).toEqual(['ns-and-i', 'barclays']);
  });
});

describe('format v12 migration (migrateProviderSettings & runMigrations)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-v12-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('migrates boolean fallback and claudeFor idempotently while preserving omitted vs empty claudeFor', () => {
    const raw: Record<string, unknown> = {
      models: {
        tasks: {
          'read-document': { engine: 'inference', fallback: true, claudeFor: ['ns-and-i'] },
          'check-reading': { engine: 'inference', fallback: false },
          'read-receipt': { engine: 'inference', claudeFor: [] },
        },
      },
    };
    expect(migrateProviderSettings(raw)).toBe(true);
    expect(raw.models).toEqual({
      allowedDestinations: ['Anthropic'],
      tasks: {
        'read-document': {
          engine: 'inference',
          fallback: { engine: 'claude-cli', model: 'sonnet', effort: 'high' },
          overrides: [{ institutions: ['ns-and-i'], engine: 'claude-cli', model: 'sonnet', effort: 'high' }],
        },
        'check-reading': { engine: 'inference' },
        'read-receipt': { engine: 'inference', overrides: [] },
      },
    });
    // Running again is a no-op.
    const snapshot = structuredClone(raw);
    expect(migrateProviderSettings(raw)).toBe(false);
    expect(raw).toEqual(snapshot);
    expect(() => SettingsSchema.parse(raw)).not.toThrow();
  });

  it('preserves omitted claudeFor (NS&I default) separately from explicit empty claudeFor: []', () => {
    const omitted: Record<string, unknown> = { models: { tasks: { 'read-document': { engine: 'inference' } } } };
    migrateProviderSettings(omitted);
    const parsedOmitted = SettingsSchema.parse(omitted);
    expect(parsedOmitted.models.tasks['read-document']?.overrides).toBeUndefined();
    expect(resolveTask('read-document', parsedOmitted.models.tasks).claudeFor).toEqual(['ns-and-i']);

    const cleared: Record<string, unknown> = { models: { tasks: { 'read-document': { engine: 'inference', claudeFor: [] } } } };
    migrateProviderSettings(cleared);
    const parsedCleared = SettingsSchema.parse(cleared);
    expect(parsedCleared.models.tasks['read-document']?.overrides).toEqual([]);
    expect(resolveTask('read-document', parsedCleared.models.tasks).claudeFor).toEqual([]);
  });

  it('upgrades a v11 data directory to v12 and enforces read-only guard for newer formats', async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify({ format: 'finance-data', version: 11, baseCurrency: 'GBP', createdAt: '2026-10-01T00:00:00Z' }));
    await writeFile(path.join(dir, 'settings.json'), JSON.stringify({ models: { tasks: { 'read-document': { engine: 'inference', fallback: true } } } }));
    const res = await runMigrations(dir, () => undefined);
    expect(res).toMatchObject({ from: 11, to: FORMAT_VERSION });
    const saved = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as { models: { allowedDestinations: string[]; tasks: Record<string, { fallback?: unknown }> } };
    expect(saved.models.allowedDestinations).toEqual(['Anthropic']);
    expect(saved.models.tasks['read-document']?.fallback).toEqual({ engine: 'claude-cli', model: 'sonnet', effort: 'high' });

    // Older-version rollback safety: a data dir marked newer than FORMAT_VERSION is read-only.
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify({ format: 'finance-data', version: FORMAT_VERSION + 1, baseCurrency: 'GBP', createdAt: '2026-10-01T00:00:00Z' }));
    const store = await Store.open(dir);
    await expect(store.setSettings(store.settings)).rejects.toThrow(/read-only/i);
  });
});

describe('CLI environment allow-list and transcript sanitization', () => {
  it('strips .env secrets from CLI child environments and only forwards FAKE_* under Vitest', () => {
    const fakeSource: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/example',
      LANG: 'en_GB.UTF-8',
      FINANCE_SESSION_SECRET: 'super-secret-session',
      FINANCE_OIDC_CLIENT_SECRET: 'super-secret-oidc',
      FINANCE_T212_API_SECRET: 'super-secret-t212',
      INFERENCE_API_KEY: 'super-secret-inference',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      FAKE_CLAUDE_MODE: 'slow',
    };
    const prodEnv = cliEnv({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, fakeSource);
    expect(prodEnv.PATH).toBe('/usr/bin');
    expect(prodEnv.HOME).toBe('/home/example');
    expect(prodEnv.NO_COLOR).toBe('1');
    expect(prodEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    expect(prodEnv.FINANCE_SESSION_SECRET).toBeUndefined();
    expect(prodEnv.FINANCE_OIDC_CLIENT_SECRET).toBeUndefined();
    expect(prodEnv.FINANCE_T212_API_SECRET).toBeUndefined();
    expect(prodEnv.INFERENCE_API_KEY).toBeUndefined();
    expect(prodEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(prodEnv.FAKE_CLAUDE_MODE).toBeUndefined();

    const testEnv = cliEnv({}, { ...fakeSource, VITEST: 'true' });
    expect(testEnv.FAKE_CLAUDE_MODE).toBe('slow');
    expect(testEnv.FINANCE_SESSION_SECRET).toBeUndefined();
  });

  it('strips ACP image/audio base64 blocks as well as Anthropic base64 and data URIs', () => {
    const big = 'A'.repeat(200);
    const cleaned = sanitiseEvent({
      prompt: [
        { type: 'image', mimeType: 'image/png', data: big },
        { type: 'audio', mimeType: 'audio/wav', data: big },
        { type: 'base64', media_type: 'application/pdf', data: big },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${big}` } },
        { type: 'text', text: 'Keep me' },
      ],
    }) as { prompt: Record<string, unknown>[] };
    expect(cleaned.prompt[0]!.data).toBe(`[not kept: the file's ${big.length} characters of base64]`);
    expect(cleaned.prompt[1]!.data).toBe(`[not kept: the file's ${big.length} characters of base64]`);
    expect(cleaned.prompt[2]!.data).toBe(`[not kept: the file's ${big.length} characters of base64]`);
    expect((cleaned.prompt[3]!.image_url as { url: string }).url).toContain('[not kept:');
    expect(cleaned.prompt[4]!.text).toBe('Keep me');
  });

  it('formats Claude, Gemini and GPT model names cleanly in shortModel()', () => {
    expect(shortModel('claude-sonnet-5-5')).toBe('Sonnet');
    expect(shortModel('gemini-4-neon-high')).toBe('Gemini 4 Neon');
    expect(shortModel('gemini-3.8-flash')).toBe('Gemini 3.8 Flash');
    expect(shortModel('gpt-6.2-sol')).toBe('GPT-6.2 Sol');
    expect(shortModel('vision-extract')).toBe('vision-extract');
  });
});

describe('re-reading imports made by local or custom model providers', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-reread-local-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('allows starting a reread on a committed local inference import (not rejected as deterministic)', async () => {
    const store = await Store.open(path.join(dir, 'data'), { watch: false });
    const work = new WorkArea(path.join(dir, 'work'));
    const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
    await svc.init();
    const bytes = Buffer.from('statement screenshot');
    const record: ImportRecord = {
      id: 'imp_20261001_120000_0001',
      status: 'committed',
      createdAt: '2026-10-01T12:00:00Z',
      updatedAt: '2026-10-01T12:00:00Z',
      committedAt: '2026-10-01T12:01:00Z',
      origin: 'upload',
      document: { id: documentId(sha256(bytes)), sha256: sha256(bytes), fileName: 'shot.png', mediaType: 'image/png', size: bytes.length, path: 'documents/2026/shot.png' },
      extraction: { engine: 'inference', engineVersion: 'extract-17', warnings: [], raw: ExtractionSchema.parse({ documentType: 'transactions_screenshot', accounts: [] }) },
    };
    await store.saveImport(record, 'test import');
    // With rereadDocuments off, it must reach the setting gate (not the "OFX, QIF..." deterministic refusal).
    await expect(svc.startReread(record.id)).rejects.toThrow(/Reading stored documents again is off/);
  });
});
