import { isTaskTerminalStatus } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

describe('isTaskTerminalStatus', () => {
  it.each(['completed', 'failed', 'cancelled'])('returns true for terminal status %s', (status) => {
    expect(isTaskTerminalStatus(status)).toBe(true);
  });

  it.each(['open', 'pending', 'deferred', 'hold', 'claimed', 'in_progress', 'unknown'])(
    'returns false for non-terminal status %s',
    (status) => {
      expect(isTaskTerminalStatus(status)).toBe(false);
    },
  );

  it('returns false for empty string', () => {
    expect(isTaskTerminalStatus('')).toBe(false);
  });
});
