#!/usr/bin/env bash
set -euo pipefail

: "${REPOSITORY:?REPOSITORY is required}"
: "${BASE_REF:?BASE_REF is required}"
: "${HEAD_REF:?HEAD_REF is required}"
: "${STANDARDS_ROOT:?STANDARDS_ROOT is required}"

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$here/lib.sh"

engine="$STANDARDS_ROOT/distribution/sync-manifest.sh"
[[ -x "$engine" || -f "$engine" ]] || {
  echo "::error::sync-manifest.sh missing under $STANDARDS_ROOT"
  exit 1
}

if ! dest_paths="$(
  bash "$engine" dest-paths --source-root "$STANDARDS_ROOT" --target "${REPOSITORY,,}"
)"; then
  echo "::error::failed to resolve managed destination paths for $REPOSITORY"
  exit 1
fi

if [[ -z "${dest_paths//[$'\t\r\n ']/}" ]]; then
  standards_repository=melodic-software/standards
  case "${REPOSITORY,,}" in
    "$standards_repository")
      echo "$REPOSITORY is the source of the managed files, so none are synced to it."
      exit 0
      ;;
    "${standards_repository%/*}"/*)
      print_error_annotation \
        "$REPOSITORY is not listed in the sync manifest of $standards_repository, so it gets no managed files and this check protects nothing here." \
        "Fix: add it under targets in distribution/sync-manifest.yml in $standards_repository, as \"Adopting a new repository\" in distribution/README.md there describes. After that change merges, re-run this check." \
        "Not a fix: turning this check off, or copying the managed files here by hand."
      exit 1
      ;;
    *)
      echo "Repository $REPOSITORY is not a sync-manifest target — no-op."
      exit 0
      ;;
  esac
fi

declare -A managed_set=()
read_path_set managed_set "$dest_paths"

subject="${SUBJECT:-This PR}"

if [[ -n "${CHANGED_PATHS_FILE:-}" ]]; then
  if [[ ! -f "$CHANGED_PATHS_FILE" ]]; then
    echo "::error::changed-paths file $CHANGED_PATHS_FILE is missing"
    exit 1
  fi
  mapfile -d '' -t changed <"$CHANGED_PATHS_FILE"
else
  if [[ "$BASE_REF" != "$HEAD_REF" ]]; then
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

link_status=0
if [[ "$(bash "$here/standards-link.sh" touched <(printf '%s\0' "${changed[@]}"))" == true ]]; then
  bash "$here/standards-link.sh" check "${HEAD_TREE:-$PWD}" || link_status=1
fi

hits=()
for path in "${changed[@]}"; do
  [[ -n "$path" && -n "${managed_set[$path]+x}" ]] && hits+=("$path")
done

if ((${#hits[@]} == 0)); then
  echo "No managed-file hand-edits in this diff${SUBJECT:+ (${SUBJECT})}."
  exit "$link_status"
fi

declare -A source_of=()
if mappings="$(
  bash "$engine" mappings --source-root "$STANDARDS_ROOT" --target "${REPOSITORY,,}"
)"; then
  while IFS='`' read -r _ source _ dest _; do
    [[ -n "$dest" ]] && source_of["$dest"]="$source"
  done <<<"$mappings"
fi

lines=(
  "$subject edits sync-manifest-managed files, which belong to melodic-software/standards."
  "Fix: undo the change to each path below here, and make it in the source file in melodic-software/standards. The standards-sync PR, opened by the sync workflow and verified automatically, delivers it."
  "Not a fix: a local edit here, a label or an exemption, or a hand-edit of the standards-sync PR."
  "Managed paths touched:"
)
for path in "${hits[@]}"; do
  lines+=("  - $path (source: ${source_of[$path]:-see distribution/sync-manifest.yml} in melodic-software/standards)")
done
print_error_annotation "${lines[@]}"
exit 1
