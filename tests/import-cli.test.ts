import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it('keeps queued statements when two more arrive with the same name', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'import-'));
  try {
    const inbox = path.join(dir, 'inbox');
    mkdirSync(inbox);
    writeFileSync(path.join(inbox, 'statement.csv'), 'first');
    const files = ['second', 'third'].map((name) => {
      mkdirSync(path.join(dir, name));
      const file = path.join(dir, name, 'statement.csv');
      writeFileSync(file, name);
      return file;
    });
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/import.ts', ...files], {
      env: { ...process.env, FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_INBOX_DIR: inbox },
    });
    expect(readdirSync(inbox).sort()).toEqual(['statement (2).csv', 'statement (3).csv', 'statement.csv']);
    expect(readFileSync(path.join(inbox, 'statement.csv'), 'utf8')).toBe('first');
    expect(readFileSync(path.join(inbox, 'statement (2).csv'), 'utf8')).toBe('second');
    expect(readFileSync(path.join(inbox, 'statement (3).csv'), 'utf8')).toBe('third');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
