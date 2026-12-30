#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${MANIFEST?}" "${TARGET?}" "${GITHUB_OUTPUT?}"

source_root=.standards-src
target_root=.target
engine="$source_root/distribution/sync-manifest.sh"
target_args=(--source-root "$source_root" --target "$TARGET")
manifest_args=("${target_args[@]}" --manifest "$MANIFEST")
checkout=(--target-root "$target_root")
update="update-shared-files"

bash "$engine" apply "${manifest_args[@]}" "${checkout[@]}"
if bash "$engine" --help | grep -E "(^|[[:space:]])$update([[:space:]]|$)" >/dev/null; then
  bash "$engine" "$update" "${target_args[@]}" "${checkout[@]}"
fi

advance_own=false
check_idx="${RUNNER_TEMP:-/tmp}/sync-apply-check.index"
rm -f "$check_idx"
if GIT_INDEX_FILE="$check_idx" git -C "$target_root" read-tree HEAD >/dev/null 2>&1 &&
  GIT_INDEX_FILE="$check_idx" git -C "$target_root" add -A >/dev/null 2>&1 &&
  [[ "$(GIT_INDEX_FILE="$check_idx" git -C "$target_root" write-tree 2>/dev/null)" != "$(git -C "$target_root" rev-parse 'HEAD^{tree}' 2>/dev/null)" ]]; then
  advance_own=true
elif [[ "${GITHUB_EVENT_NAME:-}" == "schedule" && "$(date -u +%u)" == "1" ]]; then
  advance_own=true
elif [[ "${GITHUB_EVENT_NAME:-}" == "workflow_dispatch" && -f "${GITHUB_EVENT_PATH:-}" ]] && jq -e '(.inputs.advance_own // .inputs["advance-own"] // false) | tostring == "true"' "$GITHUB_EVENT_PATH" >/dev/null 2>&1; then
  advance_own=true
fi
rm -f "$check_idx"
{
  echo "advance-own=${advance_own}"
  echo "managed-workflows<<EOF"
  bash "$engine" dest-paths "${manifest_args[@]}" | { grep -E '^\.github/workflows/[^/]+\.ya?ml$' || true; }
  echo "EOF"
  echo "retired-workflows<<EOF"
  bash "$engine" retired-paths "${manifest_args[@]}"
  echo "EOF"
} >>"$GITHUB_OUTPUT"
