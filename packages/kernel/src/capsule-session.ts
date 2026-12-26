import { rfc8785Sha256 } from './rfc8785.js';

export type OperatingMeansEntry = {
  means_key: string;
  message: string;
  source_ref: string;
  activities?: string[];
  host?: string | null;
  expires_at?: string | null;
  status?: string;
  standing?: string;
};

export type SessionBlock = {
  etag: string;
  approx_tokens: number;
  intent_version: number;
  purpose: string;
  end_state: string;
  forbidden: string[];
  unlocked: string[];
  operating_means: Array<Record<string, unknown>>;
};

function approxTokensOf(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

/**
 * Keep the latest entry per means_key, drop retired/expired entries, and
 * label everything provisional. Delivery in the session block omits
 * `activities` (still stored and listed via list_notes) so the block stays
 * within its one-time token budget.
 */
export function normalizeOperatingMeans(
  entries: OperatingMeansEntry[],
  nowIso?: string,
): OperatingMeansEntry[] {
  const nowMs = nowIso ? Date.parse(nowIso) : Number.NaN;
  const latest = new Map<string, OperatingMeansEntry>();
  for (const entry of entries) {
    if (!entry || typeof entry.means_key !== 'string' || entry.means_key.length === 0) {
      continue;
    }
    latest.set(entry.means_key, entry);
  }
  const normalized: OperatingMeansEntry[] = [];
  for (const entry of latest.values()) {
    if (entry.status === 'retired') {
      continue;
    }
    if (entry.expires_at && !Number.isNaN(nowMs) && Date.parse(entry.expires_at) <= nowMs) {
      continue;
    }
    normalized.push({ ...entry, standing: 'provisional' });
  }
  normalized.sort((left, right) => left.means_key.localeCompare(right.means_key));
  return normalized;
}

function sessionOperatingMeans(entries: OperatingMeansEntry[]): Array<Record<string, unknown>> {
  return entries.map((entry) => {
    const row: Record<string, unknown> = {
      means_key: entry.means_key,
      message: entry.message,
      source_ref: entry.source_ref,
      standing: 'provisional',
    };
    if (entry.host) {
      row.host = entry.host;
    }
    if (entry.expires_at) {
      row.expires_at = entry.expires_at;
    }
    if (entry.status) {
      row.status = entry.status;
    }
    return row;
  });
}

export function buildSessionBlock(args: {
  intentVersion: number;
  purpose: string;
  endState: string;
  forbidden: string[];
  unlocked: string[];
  operatingMeans: OperatingMeansEntry[];
}): SessionBlock {
  const body: Record<string, unknown> = {
    intent_version: args.intentVersion,
    purpose: args.purpose,
    end_state: args.endState,
    forbidden: [...args.forbidden],
    unlocked: [...args.unlocked],
    operating_means: sessionOperatingMeans(args.operatingMeans),
  };
  const etag = `sha256:${rfc8785Sha256({ session: body })}`;
  let approx = approxTokensOf({ etag, ...body });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const next = approxTokensOf({ etag, approx_tokens: approx, ...body });
    if (next === approx) {
      break;
    }
    approx = next;
  }
  if (approx > 1800) {
    console.warn(
      `IntentMeans session block is ${approx} approx tokens, over the 1800 target; consider trimming operating means.`,
    );
  }
  return {
    etag,
    approx_tokens: approx,
    intent_version: args.intentVersion,
    purpose: args.purpose,
    end_state: args.endState,
    forbidden: [...args.forbidden],
    unlocked: [...args.unlocked],
    operating_means: sessionOperatingMeans(args.operatingMeans),
  };
}
