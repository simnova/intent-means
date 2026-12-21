import {
  asBoolean,
  asIso,
  asIsoOrNull,
  asJson,
  asNumber,
  asNumberOrNull,
  asString,
  asStringOrNull,
  type QueryResultRow,
} from '@intentmeans/db';
import type { DomainProfile, HardConstraint, IntentSnapshot, Outcome } from '@intentmeans/kernel';

export function rowProfile(row: QueryResultRow): DomainProfile {
  return asJson<DomainProfile>(row.profile);
}

export function rowIntent(row: QueryResultRow): IntentSnapshot {
  return {
    version: asNumber(row.version),
    purpose: asString(row.purpose),
    end_state: asString(row.end_state),
    outcomes: asJson<Outcome[]>(row.outcomes),
    constraints: asJson<HardConstraint[]>(row.constraints),
    forbidden: asJson<string[]>(row.forbidden),
    unlocked: asJson<string[]>(row.unlocked),
  };
}

export {
  asBoolean,
  asIso,
  asIsoOrNull,
  asJson,
  asNumber,
  asNumberOrNull,
  asString,
  asStringOrNull,
};
