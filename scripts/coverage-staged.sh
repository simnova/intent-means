#!/bin/sh
# Check the coverage of the lines this branch adds, before SonarQube does on the
# pull request. Reads the reports the test step just wrote.

# A merge commit's staged files include other people's changes.
if git rev-parse -q --verify MERGE_HEAD >/dev/null; then
  echo "SKIPPED: coverage is not checked on a merge commit"
  exit 0
fi
BASE=$(git merge-base origin/main HEAD 2>/dev/null) || {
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
