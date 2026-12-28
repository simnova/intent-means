import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: { provider: 'v8' },
    environment: 'node',
    passWithNoTests: true,
    testTimeout: 30000,
    include: ['tests/**/*.test.ts'],
  },
});
