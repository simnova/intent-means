import { IntentMeansError } from './errors.js';
import { trimChars } from './trim-chars.js';
import { ENVIRONMENT_TIERS, type EnvironmentTier, type ReviewSurface } from './types.js';

type ImVerdictCommand = {
  type: 'verdict';
  targetId: string;
  result: 'pass' | 'fail' | 'tweak';
  sha?: string;
  winnerId?: string;
  kind?: string;
  reviewSurface?: ReviewSurface;
  environmentTier?: EnvironmentTier;
  note: string;
};

type ImExceptCommand = {
  type: 'except';
  ttlHours: number;
  paths?: string[];
  outcomeId?: string;
  reason: string;
};

type ImPromoteCommand = {
  type: 'promote';
  sha: string;
  allowProtectedDeletions: boolean;
  waiveProof: boolean;
  reason: string;
};

type ImUnfreezeCommand = {
  type: 'unfreeze';
  principalId: string;
  reason: string;
};

export type ImCommand = ImVerdictCommand | ImExceptCommand | ImPromoteCommand | ImUnfreezeCommand;

const QUOTED_TAIL = /'([^']*)'\s*$/;
const SHA_TOKEN = /^sha:([0-9a-f]{7,40}|[0-9a-f]{64})$/i;
const WINNER_TOKEN = /^winner:(.+)$/;
const KIND_TOKEN = /^kind:(.+)$/;
const SURFACE_TOKEN = /^surface:(web_reviewed|headset_worn|automated)$/;
const ENV_TOKEN = new RegExp(`^env:(${ENVIRONMENT_TIERS.join('|')})$`);
const PRINCIPAL_TOKEN = /^principal:(.+)$/;
const PATHS_TOKEN = /^paths:(.*)$/;
const OUTCOME_TOKEN = /^outcome:(.+)$/;
const DURATION_TOKEN = /^(\d+)([hd])$/;

function requireQuotedTail(input: string): { body: string; quoted: string } {
  const match = input.match(QUOTED_TAIL);
  if (!match || match[1] === undefined) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'slash-command requires a trailing single-quoted note or reason',
    );
  }
  return { body: input.slice(0, match.index).trim(), quoted: match[1] };
}

function parseDurationHours(token: string, maxHours: number): number {
  const match = token.match(DURATION_TOKEN);
  if (!match) {
    throw new IntentMeansError('VALIDATION_ERROR', 'duration must be <int>h or <int>d');
  }
  const amount = Number(match[1]);
  const hours = match[2] === 'd' ? amount * 24 : amount;
  if (!Number.isInteger(hours) || hours <= 0) {
    throw new IntentMeansError('VALIDATION_ERROR', 'duration must be a positive integer');
  }
  if (hours > maxHours) {
    throw new IntentMeansError('VALIDATION_ERROR', 'duration exceeds max_exception_ttl_hours');
  }
  return hours;
}

function rejectApostropheInNote(tokens: string[]): void {
  if (tokens.some((token) => token.startsWith("'"))) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      "note or reason cannot contain a single quote/apostrophe; reword it without '",
    );
  }
}

export function parseImCommand(raw: string, maxExceptionTtlHours = 168): ImCommand {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/im ')) {
    throw new IntentMeansError('VALIDATION_ERROR', 'not an /im command');
  }
  const rest = trimmed.slice(4).trim();
  const { body, quoted } = requireQuotedTail(rest);
  const tokens = body.split(/\s+/).filter((token) => token.length > 0);
  const verb = tokens[0];
  if (!verb) {
    throw new IntentMeansError('VALIDATION_ERROR', 'missing /im verb');
  }

  rejectApostropheInNote(tokens.slice(1));

  if (verb === 'verdict') {
    const targetId = tokens[1];
    const result = tokens[2];
    if (!targetId || (result !== 'pass' && result !== 'fail' && result !== 'tweak')) {
      throw new IntentMeansError('VALIDATION_ERROR', 'verdict requires <id> <pass|fail|tweak>');
    }
    const command: ImVerdictCommand = {
      type: 'verdict',
      targetId,
      result,
      note: quoted,
    };
    for (const token of tokens.slice(3)) {
      const sha = token.match(SHA_TOKEN);
      if (sha?.[1]) {
        command.sha = sha[1].toLowerCase();
        continue;
      }
      const winner = token.match(WINNER_TOKEN);
      if (winner?.[1]) {
        command.winnerId = winner[1];
        continue;
      }
      const kind = token.match(KIND_TOKEN);
      if (kind?.[1]) {
        command.kind = kind[1];
        continue;
      }
      const surface = token.match(SURFACE_TOKEN);
      if (surface?.[1]) {
        command.reviewSurface = surface[1] as ReviewSurface;
        continue;
      }
      const env = token.match(ENV_TOKEN);
      if (env?.[1]) {
        command.environmentTier = env[1] as EnvironmentTier;
        continue;
      }
      throw new IntentMeansError('VALIDATION_ERROR', `unknown verdict token ${token}`);
    }
    return command;
  }

  if (verb === 'except') {
    const duration = tokens[1];
    const scope = tokens[2];
    if (!duration || !scope) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'except requires <duration> <paths:...|outcome:...>',
      );
    }
    if (tokens.length > 3) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `unexpected token ${tokens[3]} after except scope`,
      );
    }
    const ttlHours = parseDurationHours(duration, maxExceptionTtlHours);
    const paths = scope.match(PATHS_TOKEN);
    if (paths) {
      const rawValue = paths[1] ?? '';
      if (rawValue === "''") {
        return { type: 'except', ttlHours, paths: [''], reason: quoted };
      }
      if (rawValue.length === 0) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          "except paths: requires at least one path (or paths:'' for repo-wide)",
        );
      }
      const rawPaths = trimChars(rawValue, "'");
      const parsed = rawPaths.split(',').map((entry) => trimChars(entry.trim(), "'"));
      if (parsed.some((entry) => entry.length === 0)) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          `except paths contains an empty entry: ${scope}`,
        );
      }
      return { type: 'except', ttlHours, paths: parsed, reason: quoted };
    }
    const outcome = scope.match(OUTCOME_TOKEN);
    if (outcome?.[1]) {
      return { type: 'except', ttlHours, outcomeId: outcome[1], reason: quoted };
    }
    throw new IntentMeansError('VALIDATION_ERROR', 'except scope must be paths: or outcome:');
  }

  if (verb === 'promote') {
    const shaToken = tokens[1];
    const sha = shaToken?.match(SHA_TOKEN);
    if (!sha?.[1]) {
      throw new IntentMeansError('VALIDATION_ERROR', 'promote requires sha:<7-40hex>');
    }
    let allowProtectedDeletions = false;
    let waiveProof = false;
    for (const token of tokens.slice(2)) {
      if (token === 'allow_protected_deletions') {
        allowProtectedDeletions = true;
        continue;
      }
      if (token === 'waive_proof') {
        waiveProof = true;
        continue;
      }
      throw new IntentMeansError('VALIDATION_ERROR', `unknown promote token ${token}`);
    }
    return {
      type: 'promote',
      sha: sha[1].toLowerCase(),
      allowProtectedDeletions,
      waiveProof,
      reason: quoted,
    };
  }

  if (verb === 'unfreeze') {
    const principal = tokens[1]?.match(PRINCIPAL_TOKEN);
    if (!principal?.[1]) {
      throw new IntentMeansError('VALIDATION_ERROR', 'unfreeze requires principal:<id>');
    }
    if (tokens.length > 2) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `unexpected token ${tokens[2]} after unfreeze principal`,
      );
    }
    return { type: 'unfreeze', principalId: principal[1], reason: quoted };
  }

  throw new IntentMeansError('VALIDATION_ERROR', `unknown /im verb ${verb}`);
}

export function shaPrefixMatches(fullSha: string, prefix: string): boolean {
  const sha = fullSha.toLowerCase();
  const needle = prefix.toLowerCase();
  return sha.startsWith(needle);
}

export function imErrorReply(message: string): string {
  return `IntentMeans: ${message.replaceAll('/im', 'slash-command')}`;
}
