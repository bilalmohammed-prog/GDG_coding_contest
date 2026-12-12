import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Creates and migrates <db>_test for tests that commit results directly.
    globalSetup: ['tests/setup/global.ts'],
    // Integration tests submit real code to the running stack; sandboxes take seconds.
    testTimeout: 120_000,
  },
});
