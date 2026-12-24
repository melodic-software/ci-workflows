#!/usr/bin/env bash
set -euo pipefail

: "${PR_NUMBER?}" "${GITHUB_OUTPUT?}" "${GITHUB_STEP_SUMMARY?}"

reason="missing-broker-audience"
detail="broker-audience"
if [[ -z "$BROKER_URL" ]]; then
  reason="missing-broker-url"
  detail="broker-url"
fi
printf '::notice::Skipping auto-merge reconciliation for #%s because %s is empty.\n' "$PR_NUMBER" "$detail"
printf 'skip-status=skipped\nskip-reason=%s\n' "$reason" >>"$GITHUB_OUTPUT"
{
  printf '#### Auto-Merge: PR #%s\n\n' "$PR_NUMBER"
  printf -- "- Status: \`skipped\` (\`%s\`)\n" "$reason"
} >>"$GITHUB_STEP_SUMMARY"
