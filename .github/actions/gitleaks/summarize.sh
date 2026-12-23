#!/usr/bin/env bash
set -euo pipefail

report="$1"
log="$2"
: "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"

if ! commits="$(grep -aoE '[1-9][0-9]* commits scanned' "$log")"; then
  echo '::error::gitleaks read no commit, so the scan proves nothing. Check the checkout and log-opts.'
  exit 2
fi

jq -r -L "$(dirname -- "${BASH_SOURCE[0]}")/../_shared" --argjson commits "${commits%% *}" '
  include "findings";
  "### Secrets in the Git history\n",
  "Gitleaks read \($commits | plural(.; "commit"; "commits")) and found \(
    if . == [] then "no possible secrets"
    else length | plural(.; "possible secret"; "possible secrets") end
  ). Findings do not fail this run.\n",
  if . == [] then empty else
    "Revoke a real secret first: it stays in the history. For a false alarm, add `<commit>:<file>:<rule>:<line>` to `.gitleaksignore`.\n",
    "| Rule | Place | Date |",
    "| --- | --- | --- |",
    (sort_by(.Date, .File, .StartLine) | reverse
      | map([(.RuleID | code), place(.Commit; .File; .StartLine), .Date[:10]])
      | rows(200)),
    ""
  end
' "$report" >>"$GITHUB_STEP_SUMMARY"
