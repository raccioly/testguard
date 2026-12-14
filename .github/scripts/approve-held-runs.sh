#!/usr/bin/env bash

# Clear GitHub's first-time-contributor hold from workflow runs created for a
# GITHUB_TOKEN-authored pull request. The repository requires that approval,
# and github-actions[bot] can never graduate from it because it does not author
# the squash commit that lands on main.

# It also checks the one thing auto-merge needs: a `pull_request` run of the required workflow exists for the head. The three
# required checks attach to the PR only through that run; the `workflow_dispatch` run on the same commit does not attach, so
# a PR with only the dispatch run is blocked for good. GitHub can create the held run after the first poll found only the
# other workflow's run, so "one run approved, then none held" is not proof (v0.26.7 sha PR stayed blocked that way).

set -euo pipefail

HEAD_SHA="${1:?usage: approve-held-runs.sh HEAD_SHA PR_URL}"
PR_URL="${2:?usage: approve-held-runs.sh HEAD_SHA PR_URL}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"

REQUIRED_WORKFLOW="${TESTGUARD_REQUIRED_PR_WORKFLOW:-TestGuard CI}"
POLL_SECONDS="${TESTGUARD_HELD_RUN_POLL_SECONDS:-10}"
approved=0

held_ids() {
  gh api "repos/${GITHUB_REPOSITORY}/actions/runs?head_sha=${HEAD_SHA}" \
    --jq '[.workflow_runs[] | select(.status == "action_required" or .conclusion == "action_required") | .id] | .[]'
}

held_urls() {
  gh api "repos/${GITHUB_REPOSITORY}/actions/runs?head_sha=${HEAD_SHA}" \
    --jq '[.workflow_runs[] | select(.status == "action_required" or .conclusion == "action_required") | .html_url] | .[]'
}

required_runs() {
  gh api "repos/${GITHUB_REPOSITORY}/actions/runs?head_sha=${HEAD_SHA}" \
    --jq "[.workflow_runs[] | select(.name == \"${REQUIRED_WORKFLOW}\" and .event == \"pull_request\")] | length"
}

echo "Clearing held workflow runs on $HEAD_SHA"
REQUIRED=0
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
  # Fail closed. Treating an API failure as "no held runs" would report that
  # auto-merge can proceed while leaving the PR queued forever.
  if ! HELD=$(held_ids); then
    echo "::error::Could not inspect workflow approval holds for $HEAD_SHA; auto-merge on $PR_URL may remain blocked."
    exit 1
  fi

  for id in $HELD; do
    if gh api -X POST "repos/${GITHUB_REPOSITORY}/actions/runs/${id}/approve" >/dev/null 2>&1; then
      echo "  approved run $id"
      approved=$((approved + 1))
    else
      # A run can leave action_required between the query and the POST. The
      # final query decides whether that race is harmless.
      echo "  run $id needed no approval"
    fi
  done

  if ! REQUIRED=$(required_runs); then
    echo "::error::Could not list the workflow runs for $HEAD_SHA; auto-merge on $PR_URL may remain blocked."
    exit 1
  fi

  # Runs appear asynchronously, so nothing held is terminal only once the
  # required workflow's pull_request run exists (and, being listed, is no
  # longer held).
  if [ -z "$HELD" ] && [ "${REQUIRED:-0}" -gt 0 ]; then
    break
  fi
  if [ "$attempt" -lt 12 ]; then sleep "$POLL_SECONDS"; fi
done

if ! STILL=$(held_urls); then
  echo "::error::Could not verify workflow approval holds for $HEAD_SHA; auto-merge on $PR_URL may remain blocked."
  exit 1
fi
if [ -n "$STILL" ]; then
  echo "::error::Workflow runs are still held for approval, so auto-merge on $PR_URL will wait forever. Approve them, or re-run this workflow: $STILL"
  exit 1
fi
if [ "${REQUIRED:-0}" -eq 0 ]; then
  echo "::error::No pull_request run of \"${REQUIRED_WORKFLOW}\" exists for $HEAD_SHA, so the required checks will never attach to $PR_URL and auto-merge cannot fire. Close and reopen the PR to start one, or re-run this workflow."
  exit 1
fi
echo "✅ no run is held for approval; auto-merge can complete"
