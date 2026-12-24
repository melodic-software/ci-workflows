#!/usr/bin/env bash
set -euo pipefail

: "${MANIFEST?}" "${TARGET?}" "${GITHUB_OUTPUT?}"

bash .standards-src/distribution/sync-manifest.sh apply --source-root .standards-src --manifest "$MANIFEST" --target "$TARGET" --target-root .target
advance_own=false
check_idx="${RUNNER_TEMP:-/tmp}/sync-apply-check.index"
rm -f "$check_idx"
if GIT_INDEX_FILE="$check_idx" git -C .target read-tree HEAD >/dev/null 2>&1 && GIT_INDEX_FILE="$check_idx" git -C .target add -A >/dev/null 2>&1 && [[ "$(GIT_INDEX_FILE="$check_idx" git -C .target write-tree 2>/dev/null)" != "$(git -C .target rev-parse 'HEAD^{tree}' 2>/dev/null)" ]]; then
  advance_own=true
elif [[ "$(date -u +%u)" == "1" ]]; then
  advance_own=true
elif [[ "${GITHUB_EVENT_NAME:-}" == "workflow_dispatch" && -f "${GITHUB_EVENT_PATH:-}" ]] && jq -e '(.inputs.advance_own // .inputs["advance-own"] // false) | tostring == "true"' "$GITHUB_EVENT_PATH" >/dev/null 2>&1; then
  advance_own=true
fi
rm -f "$check_idx"
{
  echo "advance-own=${advance_own}"
  echo "managed-workflows<<EOF"
  bash .standards-src/distribution/sync-manifest.sh dest-paths --source-root .standards-src --manifest "$MANIFEST" --target "$TARGET" | { grep -E '^\.github/workflows/[^/]+\.ya?ml$' || true; }
  echo "EOF"
  echo "retired-workflows<<EOF"
  bash .standards-src/distribution/sync-manifest.sh retired-paths --source-root .standards-src --manifest "$MANIFEST" --target "$TARGET"
  echo "EOF"
} >>"$GITHUB_OUTPUT"
