import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function safeName(value) {
  return (
    String(value ?? '')
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .slice(0, 120) || 'default'
  );
}

export function resolveConfigDir(configPath) {
  return path.dirname(path.resolve(configPath));
}

export function cursorStatePath(configDir, nodeId, agent, projectId) {
  return path.join(
    configDir,
    'state',
    'cursors',
    `${safeName(nodeId || 'node')}__${safeName(agent || 'agent')}__${safeName(projectId)}.json`,
  );
}

export function readCursorState(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeCursorState(filePath, state) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, filePath);
}

export function getSavedCursor(state) {
  const n = state?.sinceSeq;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null;
}

export function getSavedCacheToken(state, key) {
  const tokens = state?.cacheTokens;
  if (!tokens || typeof tokens !== 'object') return null;
  const value = tokens[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

export function withSavedCacheToken(state, key, token) {
  const base = state && typeof state === 'object' ? { ...state } : {};
  const cacheTokens =
    base.cacheTokens && typeof base.cacheTokens === 'object' ? { ...base.cacheTokens } : {};
  if (token === null || token === undefined || token === '') delete cacheTokens[key];
  else cacheTokens[key] = token;
  base.cacheTokens = cacheTokens;
  base.updatedAt = new Date().toISOString();
  return base;
}

/**
 * Delivers output, then advances cursor state only after delivery.
 * This gives at-least-once semantics if delivery (stdout write/logging) fails.
 */
export async function deliverAndAdvanceCursor({ statePath, state, nextSinceSeq, deliver }) {
  await deliver();
  if (typeof nextSinceSeq === 'number' && Number.isInteger(nextSinceSeq) && nextSinceSeq >= 0) {
    writeCursorState(statePath, withSavedCursor(state, nextSinceSeq));
  }
}

export async function deliverAndSaveState({ statePath, state, deliver }) {
  await deliver();
  writeCursorState(statePath, state);
}
