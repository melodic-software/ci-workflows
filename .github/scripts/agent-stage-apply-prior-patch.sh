#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${PATCH_DIR?}" "${PATCH_NAME?}"
patch_file="$PATCH_DIR/$PATCH_NAME"
if [[ ! -s "$patch_file" ]]; then
  exit 0
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
tmp_index="$(mktemp "${RUNNER_TEMP:-/tmp}/prior-patch-index.XXXXXX")"
rm -f "$tmp_index"
trap 'rm -f "$tmp_index"' EXIT

if ! GIT_INDEX_FILE="$tmp_index" git read-tree HEAD; then
  echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': failed to initialize validation index."
  exit 0
fi

if ! GIT_INDEX_FILE="$tmp_index" git apply --cached --whitespace=nowarn "$patch_file" 2>/dev/null; then
  echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': patch did not apply cleanly to base index."
  exit 0
fi

if ! reason="$(
  GIT_INDEX_FILE="$tmp_index" git diff --cached --raw -z --no-renames HEAD |
    node "$SCRIPT_DIR/validate-prior-patch.mjs" 2>&1
)"; then
  echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': ${reason:-disallowed path or mode}"
  exit 0
fi

if ! git apply --3way --whitespace=nowarn "$patch_file"; then
  echo "::warning::Prior checkpoint patch '$PATCH_NAME' did not apply cleanly; resetting workspace to base and continuing."
  git reset --hard HEAD
  git clean -fd -e .automation-context
  exit 0
fi

mkdir -p .automation-context
changed_files="$(git status --short | sed 's/^/  - /')"
{
  printf '# Prior Checkpoint Resume Context\n\n'
  printf 'A prior execution leg stopped before completion (\x60%s\x60) and exported an unverified WIP patch (\x60%s\x60).\n' "${FALLBACK_REASON:-handoff}" "$PATCH_NAME"
  printf 'The partial diff has been applied to this workspace; treat it as unverified prior work and continue from this state.\n\n'
  if [[ -n "$changed_files" ]]; then
    printf '## Workspace Files Modified By Prior Leg\n\n%s\n' "$changed_files"
  fi
} >.automation-context/RESUME_CONTEXT.md
