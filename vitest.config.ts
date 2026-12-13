import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Creates and migrates <db>_test for tests that commit results directly.
    globalSetup: ['tests/setup/global.ts'],
    // Integration tests submit real code to the running stack; sandboxes take seconds.
    testTimeout: 120_000,
    // Service code logs JSON through pino; keep test output to warnings and errors.
    env: { LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn' },
  },
});
