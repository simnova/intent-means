#!/bin/sh
# Check the coverage of the lines this branch adds, before SonarQube does on the
# pull request. Reads the reports the test step just wrote.

if git merge-base --is-ancestor MERGE_HEAD origin/main 2>/dev/null; then
  # Merging main into the branch: what differs from main is the branch's own.
  BASE=MERGE_HEAD
elif git rev-parse -q --verify MERGE_HEAD >/dev/null; then
  echo "SKIPPED: coverage is not checked when merging another branch"
  exit 0
else
  BASE=$(git merge-base origin/main HEAD 2>/dev/null)
fi
[ -n "$BASE" ] || {
  echo "SKIPPED: no origin/main here, so coverage of the new lines was not checked"
  exit 0
}

new_coverage() {
  git -c core.quotePath=false diff --cached -U0 --no-color --no-ext-diff --no-renames \
    --diff-filter=d --src-prefix=a/ --dst-prefix=b/ "$BASE" | node scripts/new-coverage.mjs "$@"
}

set --
for report in apps/*/coverage/lcov.info packages/*/coverage/lcov.info; do
  [ -f "$report" ] && set -- "$@" "${report%/coverage/lcov.info}=$report"
done
new_coverage check "$@"
