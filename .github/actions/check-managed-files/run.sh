#!/usr/bin/env bash
set -euo pipefail
# Why: `wait "$!"` after `< <(...)` sometimes loses the status of a command that already ended.
shopt -s lastpipe

head_files_token="${HEAD_FILES_TOKEN:-}"
unset HEAD_FILES_TOKEN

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
  removed_paths_file="${CHANGED_PATHS_FILE%/*}/removed-${CHANGED_PATHS_FILE##*/}"
  removed=()
  [[ ! -f "$removed_paths_file" ]] || mapfile -d '' -t removed <"$removed_paths_file"
else
  if [[ "$BASE_REF" == "$HEAD_REF" ]]; then
    diff_range="$HEAD_REF"
  else
    # Triple-dot against the merge base, as a PR's changed files are:
    # https://docs.github.com/en/pull-requests/reference/branches#three-dot-and-two-dot-git-diff-comparisons
    diff_range="$BASE_REF...$HEAD_REF"
  fi

  if ! git diff --name-only --no-renames -z --diff-filter=ACDMRTUXB "$diff_range" | mapfile -d '' -t changed; then
    echo "::error::failed to diff $diff_range — cannot verify managed-file edits"
    exit 1
  fi
  if ! git diff --name-only --no-renames -z --diff-filter=D "$diff_range" | mapfile -d '' -t removed; then
    echo "::error::failed to list the files that $diff_range deletes, so managed-file edits cannot be verified"
    exit 1
  fi
fi

status=0
if [[ "$(bash "$here/standards-link.sh" touched <(printf '%s\0' "${changed[@]}"))" == true ]]; then
  bash "$here/standards-link.sh" check "${HEAD_TREE:-$PWD}" || status=1
fi

declare -A removed_set=()
for path in "${removed[@]}"; do
  removed_set["$path"]=1
done
forms_folder=.github/ISSUE_TEMPLATE
foreign_forms=()
if [[ $'\n'"$dest_paths" == *$'\n'"$forms_folder/"* ]]; then
  for path in "${changed[@]}"; do
    [[ "$path" == "$forms_folder"/* && "$path" != "$forms_folder/config.yml" ]] || continue
    [[ -n "${managed_set[$path]+x}${removed_set[$path]+x}" ]] || foreign_forms+=("$path")
  done
fi
if ((${#foreign_forms[@]} > 0)); then
  status=1
  print_error_annotation \
    "$subject adds or changes files in $forms_folder that melodic-software/standards does not deliver. It delivers the issue forms in that folder, so no other form may stand beside them." \
    "Fix: delete each path below. If a form is needed, add it to components/issue-body-contract/forms and to issue-forms in distribution/sync-manifest.yml in melodic-software/standards; the standards-sync PR then delivers it." \
    "Not a fix: another file name, or turning this check off. Only config.yml in that folder belongs to this repository." \
    "Paths:" "${foreign_forms[@]/#/  - }"
fi

hits=()
for path in "${changed[@]}"; do
  [[ -n "$path" && -n "${managed_set[$path]+x}" ]] && hits+=("$path")
done

if ((${#hits[@]} == 0)); then
  echo "No managed-file hand-edits in this diff${SUBJECT:+ (${SUBJECT})}."
  exit "$status"
fi

declare -A source_of=() mode_of=()
if mappings="$(
  bash "$engine" mappings --source-root "$STANDARDS_ROOT" --target "${REPOSITORY,,}"
)"; then
  while IFS='`' read -r _ source _ dest _ mode _; do
    [[ -n "$dest" ]] && source_of["$dest"]="$source" && mode_of["$dest"]="$mode"
  done <<<"$mappings"
fi

head_is_local=false head_tree=""
if git cat-file -e "$HEAD_REF^{commit}" 2>/dev/null; then
  head_is_local=true
else
  # https://docs.github.com/en/rest/git/trees#get-a-tree
  problem="GitHub did not answer"
  for delay in 1 3 0; do
    head_tree="$(GH_TOKEN="$head_files_token" gh api "repos/$REPOSITORY/git/trees/$HEAD_REF?recursive=1")" && break
    head_tree=""
    sleep "$delay"
  done
  if [[ -n "$head_tree" && "$(jq '.truncated == false' <<<"$head_tree")" != true ]]; then
    head_tree="" problem="GitHub cut the list off"
  fi
  [[ -n "$head_tree" ]] ||
    echo "::warning::could not read the files of $HEAD_REF ($problem), so every managed file counts as edited"
fi

edited=()
for path in "${hits[@]}"; do
  if [[ "$head_is_local" == true ]]; then
    entry="$(git ls-tree --full-tree --format='%(objectmode) %(objectname)' "$HEAD_REF" -- "$path")"
  else
    entry="$(jq -r --arg path "$path" '.tree[] | select(.path == $path) | "\(.mode) \(.sha)"' <<<"$head_tree")" || entry=""
  fi
  source="$STANDARDS_ROOT/${source_of[$path]:-}"
  if [[ -n "$entry" && -f "$source" && "$entry" == "${mode_of[$path]:-} $(git hash-object --no-filters -- "$source")" ]]; then
    echo "$path equals ${source_of[$path]} in melodic-software/standards, so it is no hand-edit."
  else
    edited+=("$path")
  fi
done
((${#edited[@]} > 0)) || exit "$status"

lines=(
  "$subject edits sync-manifest-managed files, which belong to melodic-software/standards."
  "Fix: undo the change to each path below here, and make it in the source file in melodic-software/standards. The standards-sync PR, opened by the sync workflow and verified automatically, delivers it. If a change here must arrive together with it, copy the merged source file byte for byte, with its file mode."
  "Not a fix: a local edit here, a label or an exemption, or a hand-edit of the standards-sync PR."
  "Managed paths touched:"
)
for path in "${edited[@]}"; do
  lines+=("  - $path (source: ${source_of[$path]:-see distribution/sync-manifest.yml} in melodic-software/standards)")
done
print_error_annotation "${lines[@]}"
exit 1
