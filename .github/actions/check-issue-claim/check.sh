#!/usr/bin/env bash
set -euo pipefail

claim="${ISSUE_CLAIM:?ISSUE_CLAIM is required}"
current_attempt="${GITHUB_RUN_ATTEMPT:?GITHUB_RUN_ATTEMPT is required}"
output="${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

readonly MAX_AGE_SECONDS=300

attempt="${claim%@*}"
age=$(($(date +%s) - ${claim#*@}))
if [[ "$attempt" == "$current_attempt" ]] && [[ "${HAS_TURN:-}" == "true" || "$age" -le "$MAX_AGE_SECONDS" ]]; then
  exit 0
fi
refusal="issue-claim-expired: attempt $attempt of this run checked the issue $age seconds ago. Another agent may have worked on it since, so no agent started. Fix: choose \"Re-run all jobs\", which checks again. Not a fix: \"Re-run failed jobs\", which does not."
echo "refusal=$refusal" >>"$output"
echo "::error::$refusal"
exit 1
