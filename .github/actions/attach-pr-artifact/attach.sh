#!/usr/bin/env bash
set -euo pipefail

: "${PR_NUMBER:?PR_NUMBER is required}"
: "${EVIDENCE_DIR:?EVIDENCE_DIR is required}"

if ! grep -q 'pr-artifact' < <(gh extension list 2>/dev/null || true); then
  echo "::warning title=PR Artifact preview skipped::gh pr-artifact extension is not installed; canonical evidence remains available in Actions artifacts."
  exit 0
fi

manifest="$EVIDENCE_DIR/evidence-manifest.v1.json"
summary="$EVIDENCE_DIR/pr-artifact-summary.md"
{
  echo "## Stateful Verification Evidence"
  echo ""
  if [[ -f "$manifest" ]]; then
    jq -r '"- Mode: `\(.mode)` | Outcome: `\(.outcome)` | Duration: `\(.durationMs)ms`"' "$manifest"
  fi
} >"$summary"

if ! gh pr-artifact publish --pr "$PR_NUMBER" --attach "$summary" 2>&1; then
  echo "::warning title=PR Artifact preview failed::gh pr-artifact publish failed (feature preview may be disabled); canonical evidence remains available in Actions artifacts."
fi
