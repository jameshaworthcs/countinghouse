// The dates a report is asked for (src/server/routes/report-period.ts).

import { describe, expect, it } from 'vitest';
import { reportRange } from '../src/server/routes/report-period';

const span = { first: '2025-01-10', last: '2026-12-31' };

describe('reportRange', () => {
  it('gives the dates as asked without a span', () => {
    expect(reportRange('1900-01-01', '2199-12-31')).toEqual({ from: '1900-01-01', to: '2199-12-31' });
    expect(reportRange()).toEqual({ from: undefined, to: undefined });
  });

  it.each([
    ['1900-01-01', '2199-12-31', '2025-01-10', '2026-12-31'],
    ['2025-02-01', '2026-02-01', '2025-02-01', '2026-02-01'],
    ['1900-01-01', '1901-01-01', '2025-01-10', '2025-01-10'],
    ['2150-01-01', '2151-01-01', '2026-12-31', '2026-12-31'],
    [undefined, '2199-12-31', undefined, '2026-12-31'],
    ['1900-01-01', undefined, '2025-01-10', undefined],
  ])('brings %s to %s inside the span', (from, to, first, last) => {
    expect(reportRange(from, to, span)).toEqual({ from: first, to: last });
  });

  it('refuses a date that is none, or a range backwards, before it is brought inside', () => {
    expect(() => reportRange('2026-02-30', undefined, span)).toThrow(/YYYY-MM-DD/);
    expect(() => reportRange('1899-12-31', undefined, span)).toThrow(/1900 to 2199/);
    expect(() => reportRange('2199-01-01', '2150-01-01', span)).toThrow(/on or before/);
  });
});
