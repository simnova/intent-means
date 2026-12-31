import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: { provider: 'v8' },
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Collecting coverage makes the whole-repository scans several times slower.
    testTimeout: 180000,
  },
});
