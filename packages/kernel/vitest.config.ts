import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: { provider: 'v8' },
    environment: 'node',
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    // Many kernel tests spawn git/node subprocesses, start LAN HTTP servers, or
    // open PGLite stores. Under heavy parallel load on a busy machine those
    // legitimately take longer than Vitest's 5s default test timeout and 10s
    // default hook timeout, which caused flaky timeout failures. Raising the
    // ceilings does not weaken any assertion; a genuinely hung test still fails.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
