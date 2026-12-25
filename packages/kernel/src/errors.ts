export type ErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_ROLE'
  | 'FORBIDDEN_PROJECT'
  | 'FORBIDDEN_SCOPE'
  | 'GITHUB_ADMIN_REQUIRED'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'SCOPE_HELD'
  | 'SCOPE_LIMIT_EXCEEDED'
  | 'FROZEN'
  | 'WIP_CAP_EXCEEDED'
  | 'BUDGET_EXCEEDED'
  | 'REPO_ALREADY_REGISTERED'
  | 'OPEN_SCOPES_EXIST'
  | 'AUDIT_FAILED'
  | 'VALIDATION_ERROR'
  | 'SCOPE_EXCEEDS_OUTCOME'
  | 'SHA_MISMATCH'
  | 'ALL_WATCH_PATHS_MISSING'
  | 'DEFAULT_BRANCH_UNPROTECTED'
  | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN_ROLE: 403,
  FORBIDDEN_PROJECT: 403,
  FORBIDDEN_SCOPE: 403,
  GITHUB_ADMIN_REQUIRED: 403,
  NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  SCOPE_HELD: 409,
  SCOPE_LIMIT_EXCEEDED: 409,
  FROZEN: 409,
  WIP_CAP_EXCEEDED: 409,
  BUDGET_EXCEEDED: 409,
  REPO_ALREADY_REGISTERED: 409,
  OPEN_SCOPES_EXIST: 409,
  AUDIT_FAILED: 409,
  VALIDATION_ERROR: 422,
  SCOPE_EXCEEDS_OUTCOME: 422,
  SHA_MISMATCH: 422,
  ALL_WATCH_PATHS_MISSING: 422,
  DEFAULT_BRANCH_UNPROTECTED: 422,
  RATE_LIMITED: 429,
  SERVICE_UNAVAILABLE: 503,
};

export class IntentMeansError extends Error {
  readonly status: number;
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'IntentMeansError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
  }
}

export function isIntentMeansError(error: unknown): error is IntentMeansError {
  return error instanceof IntentMeansError;
}
