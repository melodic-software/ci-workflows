#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${PATCH_DIR?}" "${PATCH_NAME?}"
patch_file="$PATCH_DIR/$PATCH_NAME"
if [[ ! -s "$patch_file" ]]; then
  exit 0
fi

git apply --3way --whitespace=nowarn "$patch_file"
mkdir -p .automation-context
changed_files="$(git status --short | sed 's/^/  - /')"
{
  printf '# Prior Checkpoint Resume Context\n\n'
  printf 'A prior execution leg stopped before completion (\x60%s\x60) and exported a verified WIP patch (\x60%s\x60).\n' "${FALLBACK_REASON:-handoff}" "$PATCH_NAME"
  printf 'The partial diff has already been applied to this workspace. Continue from this state rather than restarting from scratch.\n\n'
  if [[ -n "$changed_files" ]]; then
    printf '## Workspace Files Modified By Prior Leg\n\n%s\n' "$changed_files"
  fi
} >.automation-context/RESUME_CONTEXT.md
