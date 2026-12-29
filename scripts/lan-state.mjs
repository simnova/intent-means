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

export function cursorScopeKey(
  projectId,
  { command = 'poll', taskIds, kinds, excludeSelf, excludeNodeId, excludeAgent } = {},
) {
  const norm = (v) => {
    if (v === undefined || v === null) return '';
    const arr = Array.isArray(v) ? v : String(v).split(',');
    return arr
      .map((s) => String(s).trim())
      .filter(Boolean)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      .join(',');
  };
  const t = norm(taskIds);
  const k = norm(kinds);
  const xn = norm(excludeNodeId);
  const xa = norm(excludeAgent);
  const xs = excludeSelf ? '1' : '';
  // plain unfiltered poll keeps legacy scope name for backward compat
  if (command === 'poll' && !t && !k && !xs && !xn && !xa) return projectId;
  return [
    safeName(projectId),
    safeName(command),
    `t=${t}`,
    `k=${k}`,
    `xs=${xs}`,
    `xn=${xn}`,
    `xa=${xa}`,
  ].join('__');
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

function withSavedCursor(state, sinceSeq) {
  const base = state && typeof state === 'object' ? { ...state } : {};
  if (typeof sinceSeq === 'number' && Number.isInteger(sinceSeq) && sinceSeq >= 0) {
    base.sinceSeq = sinceSeq;
  }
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
