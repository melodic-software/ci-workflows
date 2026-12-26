#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${PATCH_DIR?}" "${PATCH_NAME?}"
patch_file="$PATCH_DIR/$PATCH_NAME"
if [[ ! -s "$patch_file" ]]; then
  exit 0
fi

if grep -Eq '^(new file mode|new mode|old mode) 120000$' "$patch_file"; then
  echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': patch contains a symlink entry."
  exit 0
fi

while IFS= read -r -d '' entry; do
  [[ -n "$entry" ]] || continue
  if [[ "$entry" == *$'\t'* ]]; then
    path_part="${entry#*$'\t'}"
    path_part="${path_part#*$'\t'}"
  else
    path_part="$entry"
  fi
  [[ -n "$path_part" ]] || continue
  raw="${path_part#./}"
  lower="${raw,,}"
  base="${lower##*/}"
  case "$lower" in
    .github/* | .git/* | .claude/* | .githooks/* | .gitmodules | automation.json | lefthook.yml | .lefthook.yml)
      echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': disallowed path '$path_part'."
      exit 0
      ;;
    *) ;;
  esac
  case "$base" in
    claude.md | agents.md | gemini.md | copilot.md | .cursorrules | .windsurfrules | .clinerules)
      echo "::warning::Skipping prior checkpoint patch '$PATCH_NAME': disallowed path '$path_part'."
      exit 0
      ;;
    *) ;;
  esac
done < <(git apply --numstat -z "$patch_file")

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
