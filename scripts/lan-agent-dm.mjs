/**
 * Compatibility shim for the legacy agent-DM wrapper.
 *
 * The DM store/routes/enrichment now live in the kernel (LanTeamServer). This
 * shim preserves the old attachAgentDm(server, { dataDir }) entrypoint for
 * callers and tests, but it does not wrap listeners or handle routes (no double
 * handling). It eagerly validates the on-disk DM store so a corrupt store still
 * fails loudly before startup, matching the historical behavior.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

function loadDmStoreFile(filePath) {
  if (!existsSync(filePath)) return { version: 1, projects: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(
      'agent-dm store ' +
        filePath +
        ' is unreadable or corrupt; refusing to start so it is not overwritten (' +
        (err instanceof Error ? err.message : String(err)) +
        ')',
    );
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !parsed.projects ||
    typeof parsed.projects !== 'object' ||
    Array.isArray(parsed.projects)
  ) {
    throw new Error(
      'agent-dm store ' +
        filePath +
        ' has an unexpected shape; refusing to start so it is not overwritten',
    );
  }
  return parsed;
}

/**
 * Legacy compatibility entrypoint. The kernel serves DM routes natively; this
 * shim only validates the store and returns harmlessly.
 */
export function attachAgentDm(_server, options = {}) {
  const dataDir = options.dataDir;
  if (typeof dataDir !== 'string' || dataDir === '') {
    throw new Error('attachAgentDm: options.dataDir is required');
  }
  const filePath = path.join(dataDir, 'agent-dm.json');
  // Eager validation: corrupt/unreadable store must fail loudly (never overwritten).
  loadDmStoreFile(filePath);
  return { attached: false, kernelNative: true, filePath };
}
