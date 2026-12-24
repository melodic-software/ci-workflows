#!/usr/bin/env bash
set -euo pipefail

report="$1"
log="$2"
: "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"

if ! commits="$(grep -aoE '[1-9][0-9]* commits scanned' "$log")"; then
  echo '::error::gitleaks read no commit, so the scan proves nothing. Check the checkout and log-opts.'
  exit 2
fi

jq -r -f "$(dirname -- "${BASH_SOURCE[0]}")/summary.jq" --argjson commits "${commits%% *}" "$report" >>"$GITHUB_STEP_SUMMARY"
