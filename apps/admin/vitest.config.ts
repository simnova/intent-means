import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    coverage: { provider: 'v8' },
    environment: 'jsdom',
    // Browser-flow tests take several seconds each on a busy machine. Every other package allows 60 s.
    testTimeout: 60_000,
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
  },
});
