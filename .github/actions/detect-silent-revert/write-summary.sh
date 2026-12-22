#!/usr/bin/env bash
set -euo pipefail

summary_file="${GITHUB_STEP_SUMMARY:-}"
[[ -n "$summary_file" && ! -d "$summary_file" ]] || exit 0

scope="${SCAN_MODE:-head}"
if [[ -n "${SCAN_TARGET:-}" ]]; then
  scope="${scope}: ${SCAN_TARGET}"
fi

{
  printf '### Silent-Revert Canary\n\n'
  printf '| Check | Result |\n| --- | --- |\n'
  printf "| Scope | \`%s\` |\n" "$scope"
  printf "| Silent-revert scan | \`%s\` |\n" "${SCAN_OUTCOME:-skipped}"
  printf "| Incident restoration | \`%s\` |\n" "${RESTORATION_OUTCOME:-skipped}"
} >>"$summary_file" 2>/dev/null || true
