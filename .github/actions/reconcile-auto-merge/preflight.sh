#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  _merged_opts="$(node "$_here/../../scripts/merge-action-options.mts" --shell \
    --forbid 'token' \
    --map 'pr-number=PR_NUMBER=' \
    --map 'base-ref=BASE_REF=' \
    --map 'is-fork=IS_FORK=false')"
  eval "$_merged_opts"
fi

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
: "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"
PR_NUMBER="${PR_NUMBER:-}"

skip_reason=""
if [[ -z "${GH_TOKEN:-}" ]]; then
  skip_reason="no-auto-merge-token"
elif [[ "${IS_FORK:-false}" == "true" ]]; then
  skip_reason="fork-pr"
fi
if [[ -n "$skip_reason" ]]; then
  {
    echo "proceed=false"
    echo "auto-merge-status=skipped"
    echo "auto-merge-reason=$skip_reason"
  } >>"$GITHUB_OUTPUT"
  {
    echo "#### Auto-Merge: PR #${PR_NUMBER}"
    echo ""
    echo "- Status: \`skipped\` (\`${skip_reason}\`)"
    if [[ -n "${BASE_REF:-}" ]]; then
      echo "- Base ref: \`${BASE_REF}\`"
    fi
  } >>"$GITHUB_STEP_SUMMARY"
  exit 0
fi
echo "proceed=true" >>"$GITHUB_OUTPUT"
