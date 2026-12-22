import { defineConfig } from 'vitest/config';

// Git-backed runner workspace tests outlast vitest's defaults on shared CI hosts.
const ci = process.env.CI === 'true';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/setup/requireTestDb.ts'],
    testTimeout: ci ? 30_000 : 5_000,
    hookTimeout: ci ? 30_000 : 10_000,
    // Integration files share one test database (truncateAll per test), so
    // files must not run in parallel against it.
    fileParallelism: false,
  },
});
