import { defineConfig } from 'vitest/config';

// Run from a git hook, GIT_DIR and others name the repository being committed to or pushed from, and every
// repository a test makes would be that one instead. Workers get the environment left here.
for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
  },
});
