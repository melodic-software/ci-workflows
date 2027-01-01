#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${PATCH_DIR?}" "${PATCH_NAME?}"
patch_file="$PATCH_DIR/$PATCH_NAME"

write_resume_context() {
  mkdir -p .automation-context
  {
    printf '# Prior Checkpoint Resume Context\n\n'
    printf 'A prior execution leg stopped before completion (reason: \x60%s\x60) and exported an unverified WIP patch (\x60%s\x60).\n' "${FALLBACK_REASON:-unknown}" "$PATCH_NAME"
    printf '%s\n' "$1"
  } >>.automation-context/RESUME_CONTEXT.md
}

continue_without_patch() {
  write_resume_context "The patch was not applied: $1. This workspace does not contain that work; start from the checked-out commit."
  exit 0
}

if [[ ! -s "$patch_file" ]]; then
  echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': the patch file is missing or empty."
  continue_without_patch "its file was not available"
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
tmp_index="$(mktemp "${RUNNER_TEMP:-/tmp}/prior-patch-index.XXXXXX")"
rm -f "$tmp_index"
trap 'rm -f "$tmp_index"' EXIT

if ! GIT_INDEX_FILE="$tmp_index" git read-tree HEAD; then
  echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': failed to initialize validation index."
  continue_without_patch "it could not be checked"
fi

if ! GIT_INDEX_FILE="$tmp_index" git apply --cached --whitespace=nowarn "$patch_file" 2>/dev/null; then
  echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': patch did not apply cleanly to base index."
  continue_without_patch "it does not fit the checked-out commit"
fi

if ! reason="$(
  GIT_INDEX_FILE="$tmp_index" git diff --cached --raw -z --no-renames HEAD |
    node "$SCRIPT_DIR/validate-prior-patch.mjs" 2>&1
)"; then
  echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': ${reason:-disallowed path or mode}"
  continue_without_patch "it changes a disallowed path or mode"
fi

if ! git apply --3way --whitespace=nowarn "$patch_file"; then
  echo "::warning::Prior checkpoint patch '$PATCH_NAME' did not apply cleanly; resetting workspace to base and continuing."
  git reset --hard HEAD
  git clean -fd -e .automation-context
  continue_without_patch "it does not fit the workspace"
fi

changed_files="$(git status --short | sed 's/^/  - /')"
write_resume_context "The partial diff has been applied to this workspace; treat it as unverified prior work and continue from this state.${changed_files:+$'\n\n## Workspace Files Modified By Prior Leg\n\n'$changed_files}"
