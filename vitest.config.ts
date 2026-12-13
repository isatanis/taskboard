import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Integration files share one test database (truncateAll per test), so
    // files must not run in parallel against it.
    fileParallelism: false,
  },
});
