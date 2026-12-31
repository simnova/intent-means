import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

const MAX_NAME_PART_LEN = 120;
const HASH_HEX_LEN = 16;
// Reserve room for writeCursorState's `.tmp-<pid>-<ms>` suffix (pid up to
// 7 digits and a 13-digit ms epoch need 26 bytes) so a long cursor file
// name plus its temp suffix still fits the 255-byte filename limit.
const MAX_CURSOR_FILENAME_BYTES = 255 - 32;

function safeName(value, maxLength = MAX_NAME_PART_LEN) {
  const original = String(value ?? '');
  const sanitized = original.trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (!sanitized) return 'default';
  // Unchanged by sanitizing and within budget: keep today's exact name so
  // existing cursors survive.
  if (sanitized === original && sanitized.length <= maxLength) return sanitized;
  // Lossy (characters replaced/trimmed or truncated): keep a readable
  // prefix within budget and disambiguate with a stable hash of the full
  // original value, so distinct identities never share one cursor file.
  const suffix = `-${createHash('sha256').update(original).digest('hex').slice(0, HASH_HEX_LEN)}`;
  return `${sanitized.slice(0, maxLength - suffix.length)}${suffix}`;
}

/**
 * Copies a cursor saved under the pre-hash file name to its new name, so an
 * upgrade does not replay old messages. Skipped when the old name could belong
 * to more than one identity: node or agent was sanitized, or a part was cut.
 */
function seedFromLegacyCursor(filePath, nodePart, agentPart, scope) {
  if (existsSync(filePath)) return;
  const sanitize = (value) =>
    String(value ?? '')
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '_') || 'default';
  const parts = [nodePart, agentPart, scope].map(sanitize);
  if (parts[0] !== String(nodePart) || parts[1] !== String(agentPart)) return;
  if (parts.some((part) => part.length > MAX_NAME_PART_LEN)) return;
  const legacyPath = path.join(path.dirname(filePath), `${parts.join('__')}.json`);
  if (legacyPath === filePath || !existsSync(legacyPath)) return;
  try {
    copyFileSync(legacyPath, filePath, constants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
}

export function resolveConfigDir(configPath) {
  return path.dirname(path.resolve(configPath));
}

export function cursorStatePath(configDir, nodeId, agent, projectId) {
  const nodePart = nodeId || 'node';
  const agentPart = agent || 'agent';
  let parts = [safeName(nodePart), safeName(agentPart), safeName(projectId)];
  let fileName = `${parts.join('__')}.json`;
  if (Buffer.byteLength(fileName, 'utf8') > MAX_CURSOR_FILENAME_BYTES) {
    // Three maximal parts cannot fit alongside separators, `.json`, and
    // the temp suffix. Re-sanitize each part under an equal share of the
    // remaining budget; safeName adds its hash whenever this truncates a
    // part, so long values differing only past the cut stay distinct.
    const budget = MAX_CURSOR_FILENAME_BYTES - '.json'.length - 2 * '__'.length;
    const share = Math.floor(budget / parts.length);
    const caps = parts.map((_, i) =>
      i === parts.length - 1 ? budget - share * (parts.length - 1) : share,
    );
    parts = [
      safeName(nodePart, caps[0]),
      safeName(agentPart, caps[1]),
      safeName(projectId, caps[2]),
    ];
    fileName = `${parts.join('__')}.json`;
  }
  // Path containment (as in PR #79): the sanitized name is a single
  // segment, and the resolved path must stay under the cursors directory.
  const cursorsDir = path.resolve(configDir, 'state', 'cursors');
  const resolved = path.resolve(cursorsDir, fileName);
  if (!resolved.startsWith(cursorsDir + path.sep)) {
    throw new Error('Invalid cursor state path');
  }
  seedFromLegacyCursor(resolved, nodePart, agentPart, projectId);
  return resolved;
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

/** Reads a cursor file that holds only a sequence number, and nothing else from it. */
export function readSeqCursorState(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const { sinceSeq, seededAt, updatedAt } = JSON.parse(readFileSync(filePath, 'utf8'));
    return { sinceSeq, seededAt, updatedAt };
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
