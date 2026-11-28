#!/usr/bin/env bash
set -euo pipefail

: "${REPOSITORY:?REPOSITORY is required}"
: "${BASE_REF:?BASE_REF is required}"
: "${HEAD_REF:?HEAD_REF is required}"
: "${STANDARDS_ROOT:?STANDARDS_ROOT is required}"

engine="$STANDARDS_ROOT/distribution/sync-manifest.sh"
[[ -x "$engine" || -f "$engine" ]] || {
  echo "::error::sync-manifest.sh missing under $STANDARDS_ROOT"
  exit 1
}

if ! dest_paths="$(
  bash "$engine" dest-paths --source-root "$STANDARDS_ROOT" --target "$REPOSITORY"
)"; then
  echo "::error::failed to resolve managed destination paths for $REPOSITORY"
  exit 1
fi

if [[ -z "${dest_paths//[$'\t\r\n ']/}" ]]; then
  echo "Repository $REPOSITORY is not a sync-manifest target — no-op."
  exit 0
fi

declare -A managed_set=()
while IFS= read -r path; do
  [[ -n "$path" ]] && managed_set["$path"]=1
done <<<"$dest_paths"

subject="${SUBJECT:-This PR}"

if [[ -n "${CHANGED_PATHS_FILE:-}" ]]; then
  if [[ ! -f "$CHANGED_PATHS_FILE" ]]; then
    echo "::error::changed-paths file $CHANGED_PATHS_FILE is missing"
    exit 1
  fi
  mapfile -d '' -t changed <"$CHANGED_PATHS_FILE"
else
  if [[ -n "$BASE_REF" && "$BASE_REF" != "$HEAD_REF" ]]; then
    # Triple-dot against the merge base, as a PR's changed files are:
    # https://docs.github.com/en/pull-requests/reference/branches#three-dot-and-two-dot-git-diff-comparisons
    diff_range="$BASE_REF...$HEAD_REF"
  else
    diff_range="$HEAD_REF"
  fi

  if ! changed_paths="$(
    git diff --name-only --no-renames --diff-filter=ACDMRTUXB "$diff_range"
  )"; then
    echo "::error::failed to diff $diff_range — cannot verify managed-file edits"
    exit 1
  fi
  mapfile -t changed <<<"$changed_paths"
fi

hits=()
for path in "${changed[@]}"; do
  [[ -n "$path" && -n "${managed_set[$path]+x}" ]] && hits+=("$path")
done

if ((${#hits[@]} == 0)); then
  echo "No managed-file hand-edits in this diff${SUBJECT:+ (${SUBJECT})}."
  exit 0
fi

{
  echo "::error::$subject edits sync-manifest-managed files. Change them in"
  echo "::error::melodic-software/standards and let standards-sync land the"
  echo "::error::update. Standards-sync PRs are opened by the sync workflow and"
  echo "::error::verified automatically; no label or exemption applies."
  printf '::error::Managed paths touched:\n'
  for path in "${hits[@]}"; do
    printf '::error::  - %s\n' "$path"
  done
} >&2
exit 1
