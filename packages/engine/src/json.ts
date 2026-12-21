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
import type {
  DecisionBudget,
  DecisionContender,
  DecisionRecord,
  DecisionStatus,
  DecisionTrigger,
  DecisionVerdict,
  DomainProfile,
  HardConstraint,
  IntentSnapshot,
  Outcome,
} from '@intentmeans/kernel';

export function rowProfile(row: QueryResultRow): DomainProfile {
  return asJson<DomainProfile>(row.profile);
}

export function rowDecision(row: QueryResultRow): DecisionRecord {
  return {
    id: asString(row.id),
    outcome_id: asString(row.outcome_id),
    surface: asString(row.surface),
    constraint_ids: asJson<string[]>(row.constraint_ids),
    status: asString(row.status) as DecisionStatus,
    question: asString(row.question),
    budget: row.budget ? asJson<DecisionBudget>(row.budget) : null,
    contenders: asJson<DecisionContender[]>(row.contenders),
    provisional_contender_id: asStringOrNull(row.provisional_contender_id),
    verdict: row.verdict ? asJson<DecisionVerdict>(row.verdict) : null,
    triggers: asJson<DecisionTrigger[]>(row.triggers ?? []),
    supersedes_id: asStringOrNull(row.supersedes_id),
    external_ref: asStringOrNull(row.external_ref),
    version: asNumber(row.version),
  };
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
