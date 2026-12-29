import type { IntentSnapshot } from '@intentmeans/kernel';
import { buildCapsule } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const REPO_A = 111;
const REPO_B = 222;

const intent: IntentSnapshot = {
  version: 1,
  purpose: 'Ship the thing.',
  end_state: 'The thing is shipped.',
  outcomes: [],
  constraints: [],
  forbidden: [],
  unlocked: [],
};

function exception(id: string, githubRepoId: number | null, expiresAt: string) {
  return {
    id,
    github_repo_id: githubRepoId,
    scope_type: 'path',
    scope_value: {},
    expires_at: expiresAt,
  };
}

function capsuleFor(
  request: Parameters<typeof buildCapsule>[0]['request'],
  exceptions: ReturnType<typeof exception>[],
) {
  return buildCapsule({ request, intent, exceptions, branchScopes: [] });
}

function ids(capsule: ReturnType<typeof buildCapsule>): string[] {
  return capsule.exceptions.map((row) => row.id);
}

describe('repo-scoped capsule exceptions', () => {
  it('includes repo A and null-repo exceptions, excludes repo B', () => {
    const capsule = capsuleFor({ github_repo_id: REPO_A }, [
      exception('b-early', REPO_B, '2027-01-01T00:00:00.000Z'),
      exception('a-1', REPO_A, '2027-02-01T00:00:00.000Z'),
      exception('null-1', null, '2027-03-01T00:00:00.000Z'),
    ]);

    expect(ids(capsule)).toEqual(['a-1', 'null-1']);
    expect(capsule.truncated).toBe(false);
  });

  it('shows repo A exception pushed out by sooner-expiring repo B exceptions', () => {
    const repoBExceptions = Array.from({ length: 11 }, (_, index) =>
      exception(
        `b-${String(index + 1).padStart(2, '0')}`,
        REPO_B,
        `2027-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
      ),
    );
    const capsule = capsuleFor({ github_repo_id: REPO_A }, [
      ...repoBExceptions,
      exception('a-1', REPO_A, '2027-12-01T00:00:00.000Z'),
    ]);

    expect(ids(capsule)).toEqual(['a-1']);
    expect(capsule.truncated).toBe(false);
  });

  it('caps 11 applicable exceptions at 10 and sets truncated', () => {
    const exceptions = Array.from({ length: 11 }, (_, index) =>
      exception(
        `app-${String(index + 1).padStart(2, '0')}`,
        index % 2 === 0 ? REPO_A : null,
        `2027-02-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
      ),
    );
    const capsule = capsuleFor({ github_repo_id: REPO_A }, exceptions);

    expect(ids(capsule)).toEqual(exceptions.slice(0, 10).map((row) => row.id));
    expect(capsule.truncated).toBe(true);
  });

  it('lists all repos exceptions with same order and cap when no github_repo_id', () => {
    const repos = [REPO_A, REPO_B, null] as const;
    const exceptions = Array.from({ length: 11 }, (_, index) =>
      exception(
        `all-${String(index + 1).padStart(2, '0')}`,
        repos[index % repos.length] ?? null,
        `2027-03-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
      ),
    );
    // Reverse input order so the result proves expiry sorting still applies.
    const capsule = capsuleFor({}, [...exceptions].reverse());

    expect(ids(capsule)).toEqual(exceptions.slice(0, 10).map((row) => row.id));
    expect(capsule.truncated).toBe(true);
  });
});
