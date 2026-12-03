#!/usr/bin/env bash

# Opens a pull request with the working-tree change a refresh job made, the way scheduled-release.yml opens the release PR:
# a new branch (never main), a GITHUB_TOKEN PR whose held first-time-contributor runs are approved, and ci.yml dispatched
# on the branch when nothing started on its head. No secret beyond GITHUB_TOKEN. Does nothing when the tree is unchanged.
#
#   open-refresh-pr.sh <branch-prefix> <title> <body-file>

set -euo pipefail

PREFIX="${1:?usage: open-refresh-pr.sh BRANCH_PREFIX TITLE BODY_FILE}"
TITLE="${2:?usage: open-refresh-pr.sh BRANCH_PREFIX TITLE BODY_FILE}"
BODY="${3:?usage: open-refresh-pr.sh BRANCH_PREFIX TITLE BODY_FILE}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"

if git diff --quiet HEAD --; then
  echo "::notice::the refresh changed nothing; no pull request."
  exit 0
fi

BRANCH="${PREFIX}-$(date -u +%Y%m%d)"
if [ "$BRANCH" = "main" ] || git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
  echo "::error::branch $BRANCH already exists (or is main); refusing to overwrite"
  exit 1
fi

git config user.name "github-actions[bot]"
git config user.email "github-actions[bot]@users.noreply.github.com"
git checkout -b "$BRANCH"
git add -A
git commit -m "chore: $TITLE"
git push origin "$BRANCH"

if PR=$(gh pr create --base main --head "$BRANCH" --title "chore: $TITLE" --body-file "$BODY" 2>/tmp/pr-err); then
  echo "Pull request: $PR"
  HEAD_SHA=$(git rev-parse HEAD)
  RUNS=$(gh api "repos/${GITHUB_REPOSITORY}/commits/${HEAD_SHA}/check-runs" --jq '.total_count')
  if [ "${RUNS:-0}" = "0" ]; then
    gh workflow run ci.yml --ref "$BRANCH"
    echo "Dispatched ci.yml on $BRANCH ($HEAD_SHA)"
  fi
  .github/scripts/approve-held-runs.sh "$HEAD_SHA" "$PR"
else
  cat /tmp/pr-err
  if grep -q 'not permitted to create or approve pull requests' /tmp/pr-err; then
    echo "::error::GITHUB_TOKEN may not open a pull request (Settings -> Actions -> General -> Workflow permissions: tick \"Allow GitHub Actions to create and approve pull requests\"). The branch $BRANCH is pushed; open the PR by hand: gh pr create --base main --head $BRANCH"
  else
    echo "::error::gh pr create failed for $BRANCH; see the output above."
  fi
  exit 1
fi
