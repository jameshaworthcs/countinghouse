// How long a reading took is kept with the import. The system clock can be set back while one is read;
// the time it took cannot be less than none, and an import that says so cannot be saved.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acct, importing, type Importing } from './importing';

const QIF = Buffer.from(['!Type:Bank', 'D01/09/2026', 'T-5.00', 'PEXAMPLE SHOP', '^', ''].join('\n'));

describe('the system clock set back while a document is read', () => {
  let app: Importing;
  beforeEach(async () => {
    app = await importing([acct('current', 'current')]);
    // Each time it is asked, a minute earlier than the last.
    let now = Date.parse('2026-09-20T12:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => (now -= 60_000));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  it('is read, and saved to wait for review', async () => {
    const record = await app.upload('statement.qif', QIF, 'current');
    expect(record.extraction.error).toBeUndefined();
    expect(record.status).toBe('review');
    expect(record.extraction.durationMs).toBeGreaterThanOrEqual(0);
    expect(record.draft!.sections[0]!.transactions).toHaveLength(1);
  });

  it('says why one could not be read, and keeps that', async () => {
    const record = await app.upload('statement.pdf', Buffer.from('%PDF-1.4 nothing in it'), 'current');
    expect(record).toMatchObject({ status: 'failed', extraction: { error: 'A model was asked to read it.' } });
    expect(record.extraction.durationMs).toBeGreaterThanOrEqual(0);
  });
});
