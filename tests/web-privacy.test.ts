// Privacy mode in sentences and hover titles, and what the demo says of the machine it runs on
// (src/web/lib/privacy.ts, statutory.ts, system.ts).

import { describe, expect, it } from 'vitest';
import type { SystemResponse } from '../src/shared/api';
import { figureParts, withoutFigures } from '../src/web/lib/privacy';
import { isStatutory } from '../src/web/lib/statutory';
import { demoPath, maskedSystem, withoutHosts, withoutMachine, withoutPaths } from '../src/web/lib/demo-mask';

const figures = (text: string) => figureParts(text).flatMap((p) => (p.figure ? [p.text.trim()] : []));

describe('figures in a sentence', () => {
  it('finds amounts with a currency, their sign and their size with them', () => {
    expect(figures('Rent £1,800 and a refund of -£64.50, then £12.3k')).toEqual(['£1,800', '-£64.50', '£12.3k']);
    expect(figures('typical (£4,974–£5,781, 12 months)')).toEqual(['£4,974', '£5,781']);
    expect(figures('Card payment of US$25.00 or €1,250.5')).toEqual(['US$25.00', '€1,250.5']);
  });

  it('finds amounts with pence and no sign', () => {
    expect(figures('you 2000.00, relief 1,000.00')).toEqual(['2000.00', '1,000.00']);
  });

  it('finds a sign after the currency, and thousands set apart by a space', () => {
    for (const amount of ['SEK −40', 'SEK -40', 'SEK +40', 'SEK−40.50', '£−40', '-£40', 'SEK 1 240', 'SEK −1 240.50', 'SEK 1\u00a0240', 'SEK 1\u202f240\u202f500', '1 240 SEK', '−1 240.50 SEK', '1 240.50', '£12 345']) {
      expect(figures(`Interest ${amount} on it`), amount).toEqual([amount]);
      expect(withoutFigures(`Interest ${amount} on it`), amount).toBe('Interest ••• on it');
    }
    // Digits that are not in threes are another number.
    expect(figures('Paid £40 2026 and £5 12 times')).toEqual(['£40', '£5']);
    expect(figures('row 1 240 of 3 500, SEK rate')).toEqual([]);
  });

  it('leaves dates, counts, percentages, years and paragraph numbers', () => {
    for (const text of ['12 Dec 2026', '1,813 transactions', 'up 36%, or 4.25%', 'tax year 2026/27', 'FRS 105 para 12.18', '2026-12-23', 'version 2.1.356']) expect(figures(text), text).toEqual([]);
  });

  it('keeps every character, so the sentence reads the same with privacy mode off', () => {
    for (const text of ['Spent £5.00.', '£1', '', 'No figures', 'A £2,000.00 B 3.50 C']) expect(figureParts(text).map((p) => p.text).join('')).toBe(text);
  });

  it('takes the amounts out of a hover title and leaves its words', () => {
    expect(withoutFigures('Eating out, Oct 26: £276.11')).toBe('Eating out, Oct 26: •••');
    expect(withoutFigures('Loan: £1,200.00 (38.1%)')).toBe('Loan: ••• (38.1%)');
  });
});

describe('a rule’s own amounts', () => {
  it('knows the statutory limits in the tax tables', () => {
    for (const limit of ['£20,000', '£12,570', '£3,000', '£60,000', '£1,000']) expect(isStatutory(limit), limit).toBe(true);
  });

  it('takes anything else to be yours, the same number with pence or a sign included', () => {
    for (const yours of ['£20,000.00', '-£20,000', '£19,874', '£25', '20,000', 'US$20,000']) expect(isStatutory(yours), yours).toBe(false);
  });
});

describe('the demo and the machine it runs on', () => {
  it('shows a folder by its name alone', () => {
    expect(demoPath('/home/someone/dev/demo-data')).toBe('…/demo-data');
    expect(withoutPaths('2.1.356 at /home/someone/.local/bin/claude, using your login')).toBe('2.1.356 at …/claude, using your login');
    expect(withoutPaths('GET /imports is a route, and/or not')).toBe('GET /imports is a route, and/or not');
  });

  it('takes hosts out of a model service’s words, and leaves its models and versions', () => {
    expect(withoutHosts('gpu-box:8080: 5 models ready')).toBe('model-service.example: 5 models ready');
    expect(withoutHosts('Inference service (http://192.0.2.7:8080/v1)')).toBe('Inference service (model-service.example/v1)');
    expect(withoutHosts('10.0.0.4 is not reachable')).toBe('model-service.example is not reachable');
    expect(withoutHosts('version 2.1 of vision-extract')).toBe('version 2.1 of vision-extract');
  });

  it('takes the machine out of an error, and leaves files, routes and public sites', () => {
    expect(withoutMachine('POST http://gpu-box.example.net:8080/v1/chat failed: connect ECONNREFUSED 192.0.2.7:8080')).toBe('POST model-service.example/v1/chat failed: connect ECONNREFUSED model-service.example');
    expect(withoutMachine('ENOENT: no such file, open \'/home/someone/x/.work/imports/a.pdf\'')).toBe("ENOENT: no such file, open '…/a.pdf'");
    for (const text of ['statement-oct.pdf could not be read', 'GET /api/imports/imp_1 answered 404', 'read from www.gov.uk', 'extract-17 gave no rows']) expect(withoutMachine(text), text).toBe(text);
  });

  it('masks what /system shows and keeps the ids and keys things are chosen by', () => {
    const provider = { id: 'inference', label: 'Inference service (gpu-box.example:8080)', driver: 'openai-compat', locality: 'local', destination: 'gpu-box.example:8080', destinationKey: 'origin:http://gpu-box.example:8080', detail: 'gpu-box.example:8080: ready' };
    const s = {
      dataDir: '/home/someone/x/demo-data',
      inboxDir: '/home/someone/x/inbox',
      workDir: '/home/someone/x/.work/demo-data',
      inbox: { dir: '/home/someone/x/inbox' },
      engines: [{ id: 'claude-cli', available: true, detail: 'at /home/someone/.local/bin/claude', external: true }],
      providers: [provider],
      git: { enabled: false, dirty: 0 },
    } as unknown as SystemResponse;
    const m = maskedSystem(s);
    const { destinationKey, ...shown } = m.providers![0]!;
    expect(destinationKey).toBe(provider.destinationKey);
    expect(shown.id).toBe('inference');
    expect(JSON.stringify([m.dataDir, m.inboxDir, m.workDir, m.inbox, m.engines, shown])).not.toMatch(/someone|gpu-box/);
  });
});
