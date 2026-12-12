import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Integration tests submit real code to the running stack; sandboxes take seconds.
    testTimeout: 120_000,
  },
});
