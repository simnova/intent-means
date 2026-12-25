import { IntentMeansError } from './errors.js';
import type { DomainProfile, Surface } from './types.js';

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a positive integer`);
  }
  return value;
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a string array`);
  }
  return value;
}

export function validateProfile(input: unknown): DomainProfile {
  if (!input || typeof input !== 'object') {
    throw new IntentMeansError('VALIDATION_ERROR', 'profile must be an object');
  }
  const raw = input as Record<string, unknown>;
  const surfacesRaw = raw.surfaces;
  if (!Array.isArray(surfacesRaw)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'profile.surfaces must be an array');
  }
  const surfaces: Surface[] = surfacesRaw.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new IntentMeansError('VALIDATION_ERROR', `surfaces[${index}] must be an object`);
    }
    const surface = entry as Record<string, unknown>;
    if (typeof surface.id !== 'string' || surface.id.length === 0) {
      throw new IntentMeansError('VALIDATION_ERROR', `surfaces[${index}].id is required`);
    }
    return {
      id: surface.id,
      accepted_kinds: requireStringArray(
        surface.accepted_kinds,
        `surfaces[${index}].accepted_kinds`,
      ),
      metrics_schema: requireStringArray(
        surface.metrics_schema ?? [],
        `surfaces[${index}].metrics_schema`,
      ),
    };
  });
  const surfaceIds = new Set(surfaces.map((surface) => surface.id));
  if (surfaceIds.size !== surfaces.length) {
    throw new IntentMeansError('VALIDATION_ERROR', 'surface ids must be unique');
  }

  const scopeGate = raw.scope_gate;
  if (!scopeGate || typeof scopeGate !== 'object') {
    throw new IntentMeansError('VALIDATION_ERROR', 'profile.scope_gate is required');
  }
  const gate = scopeGate as Record<string, unknown>;
  const amberMaxFiles = requirePositiveInt(gate.amber_max_files, 'amber_max_files');
  const redMaxFiles = requirePositiveInt(gate.red_max_files, 'red_max_files');
  if (amberMaxFiles >= redMaxFiles) {
    throw new IntentMeansError('VALIDATION_ERROR', 'amber_max_files must be < red_max_files');
  }

  const provenance = raw.provenance_policy;
  if (!provenance || typeof provenance !== 'object') {
    throw new IntentMeansError('VALIDATION_ERROR', 'profile.provenance_policy is required');
  }
  const botsRaw = (provenance as Record<string, unknown>).allowlisted_bots;
  if (!Array.isArray(botsRaw)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'allowlisted_bots must be an array');
  }

  const attention = raw.attention_budget;
  if (!attention || typeof attention !== 'object') {
    throw new IntentMeansError('VALIDATION_ERROR', 'profile.attention_budget is required');
  }
  const budget = attention as Record<string, unknown>;

  const profile: DomainProfile = {
    surfaces,
    scope_gate: {
      path_groups: requireStringArray(gate.path_groups, 'path_groups'),
      amber_max_files: amberMaxFiles,
      amber_max_path_groups: requirePositiveInt(
        gate.amber_max_path_groups,
        'amber_max_path_groups',
      ),
      red_max_files: redMaxFiles,
      protected_deletions: requireStringArray(
        gate.protected_deletions ?? [],
        'protected_deletions',
      ),
      max_exception_ttl_hours: requirePositiveInt(
        gate.max_exception_ttl_hours,
        'max_exception_ttl_hours',
      ),
      max_open_scopes_per_principal: requirePositiveInt(
        gate.max_open_scopes_per_principal,
        'max_open_scopes_per_principal',
      ),
    },
    provenance_policy: {
      allowlisted_bots: botsRaw.map((entry, index) => {
        if (!entry || typeof entry !== 'object') {
          throw new IntentMeansError(
            'VALIDATION_ERROR',
            `allowlisted_bots[${index}] must be an object`,
          );
        }
        const bot = entry as Record<string, unknown>;
        if (typeof bot.github_user_id !== 'number' || typeof bot.outcome_id !== 'string') {
          throw new IntentMeansError(
            'VALIDATION_ERROR',
            `allowlisted_bots[${index}] requires github_user_id and outcome_id`,
          );
        }
        return {
          github_user_id: bot.github_user_id,
          outcome_id: bot.outcome_id,
          ...(typeof bot.label === 'string' ? { label: bot.label } : {}),
        };
      }),
    },
    attention_budget: {
      max_open_real_surface: requirePositiveInt(
        budget.max_open_real_surface,
        'max_open_real_surface',
      ),
      max_pending_prs_per_surface: requirePositiveInt(
        budget.max_pending_prs_per_surface,
        'max_pending_prs_per_surface',
      ),
    },
  };

  if (typeof raw.alert_webhook_url === 'string') {
    profile.alert_webhook_url = raw.alert_webhook_url;
  }
  return profile;
}
