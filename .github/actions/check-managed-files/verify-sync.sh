#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${REPOSITORY:?REPOSITORY is required}"
: "${BASE_REF:?BASE_REF is required}"
: "${HEAD_REF:?HEAD_REF is required}"
: "${STANDARDS_ROOT:?STANDARDS_ROOT is required}"
STANDARDS_SHA="$(git -C "$STANDARDS_ROOT" rev-parse HEAD 2>/dev/null)" || STANDARDS_SHA=""
actions="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
guard="$actions/check-managed-files"
# shellcheck source=../download-standards/lib.sh
source "$actions/download-standards/lib.sh"
# shellcheck source=lib.sh
source "$guard/lib.sh"

fail() {
  local -a lines=(
    "Standards-sync PR does not match standards main at ${STANDARDS_SHA:-an unknown commit}, the commit it was made from."
  )
  local line
  for line in "$@"; do
    lines+=("  - $line")
  done
  lines+=("Re-run the standards sync to regenerate this PR; do not hand-edit a sync PR.")
  print_error_annotation "${lines[@]}"
  exit 1
}

[[ "$STANDARDS_SHA" =~ ^[0-9a-f]{40}$ ]] ||
  fail "could not resolve the standards checkout at $STANDARDS_ROOT to a commit"

[[ -f "$STANDARDS_ROOT/distribution/sync-manifest.mjs" ]] ||
  fail "standards@$STANDARDS_SHA has no distribution/sync-manifest.mjs"
engine="$STANDARDS_ROOT/distribution/sync-manifest.sh"

if ! dest_paths="$(
  bash "$engine" dest-paths --source-root "$STANDARDS_ROOT" --target "${REPOSITORY,,}"
)"; then
  fail "could not resolve managed destination paths for $REPOSITORY"
fi
declare -A managed_set=()
read_path_set managed_set "$dest_paths"
((${#managed_set[@]} > 0)) || fail "$REPOSITORY is not a sync-manifest target at this SHA"

if ! retired_paths="$(
  bash "$engine" retired-paths --source-root "$STANDARDS_ROOT" --target "${REPOSITORY,,}"
)"; then
  fail "could not resolve retired destination paths for $REPOSITORY"
fi
declare -A retired_set=()
read_path_set retired_set "$retired_paths"

scratch="$(mktemp -d)"
worktree="$scratch/head"
cleanup() {
  git worktree remove --force "$worktree" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT

problems=()
readonly shared_manifest=shared-files.json shared_starter=shared-files.mjs

check_shared_files() {
  local root="$scratch/shared" base_list="$scratch/base" file mode head_mode problem
  local -a modes=(ls-tree '--format=%(objectmode)')
  mkdir "$root"
  for file in "$shared_manifest" "$shared_starter"; do
    if ! mode="$(git "${modes[@]}" "$base" -- "$file")" ||
      ! head_mode="$(git "${modes[@]}" "$HEAD_REF" -- "$file")"; then
      fail "could not read the mode of $file at the merge base and the head"
    fi
    if [[ "$file" == "$shared_starter" && -z "$mode$head_mode" ]]; then
      continue
    fi
    if [[ ! "$mode" =~ ^100(644|755)$ || "$mode" != "$head_mode" ]]; then
      problems+=("$file: must remain a regular file with the same mode")
      return
    fi
    git cat-file blob "$HEAD_REF:$file" >"$root/$file" || fail "could not read $file at the head"
  done
  git cat-file blob "$base:$shared_manifest" >"$base_list" ||
    fail "could not read $shared_manifest at the merge base"
  if ! problem="$(node "$guard/verify-shared-files.cjs" \
    "$base_list" "$root" "$shared_manifest" "$modified_starter" 2>&1 >/dev/null)"; then
    problems+=("$shared_manifest: ${problem:-could not verify recorded commits and starter}")
  fi
}

git diff --name-status -z --no-renames "$BASE_REF...$HEAD_REF" >"$scratch/diff" ||
  fail "could not diff $BASE_REF...$HEAD_REF"
mapfile -d '' -t diff_fields <"$scratch/diff"
shared_modified=false
modified_starter=""
i=0
while ((i < ${#diff_fields[@]})); do
  status="${diff_fields[i]}"
  path="${diff_fields[i + 1]}"
  ((i += 2))
  case "${path##*/}" in
    "$shared_manifest" | "$shared_starter")
      if [[ "$status" != M || "$path" == */* ]]; then
        problems+=("$path: sync can only modify existing root files of this name")
      else
        shared_modified=true
        if [[ "$path" == "$shared_starter" ]]; then modified_starter="$path"; fi
      fi
      continue
      ;;
    *) ;;
  esac
  case "$status" in
    M | A)
      if [[ -z "${managed_set[$path]+x}" ]]; then
        problems+=("$path: not a managed destination for $REPOSITORY")
      fi
      ;;
    D)
      if [[ -z "${retired_set[$path]+x}" ]]; then
        problems+=("$path: deleted; sync never deletes")
      fi
      ;;
    *) problems+=("$path: change type $status; sync only adds or modifies files") ;;
  esac
done
if [[ "$shared_modified" == true ]]; then
  base="$(git merge-base "$BASE_REF" "$HEAD_REF")" || fail "could not resolve the merge base"
  check_shared_files
fi

GIT_LFS_SKIP_SMUDGE=1 git worktree add --quiet --detach "$worktree" "$HEAD_REF" ||
  fail "could not check out $HEAD_REF into a scratch worktree"

if ! bash "$engine" apply --source-root "$STANDARDS_ROOT" \
  --target "${REPOSITORY,,}" --target-root "$worktree" >/dev/null; then
  problems+=("sync-manifest apply at $STANDARDS_SHA failed on the PR head")
elif GIT_LFS_SKIP_SMUDGE=1 git -C "$worktree" -c core.fileMode=true status --porcelain -z \
  --untracked-files=all --ignored=matching >"$scratch/status"; then
  mapfile -d '' -t status_fields <"$scratch/status"
  i=0
  while ((i < ${#status_fields[@]})); do
    entry="${status_fields[i]}"
    problems+=("${entry:3}: differs from apply at $STANDARDS_SHA (${entry:0:2})")
    # A staged rename or copy carries its source path as the next field:
    # https://git-scm.com/docs/git-status#_porcelain_format_version_1
    case "$entry" in R* | C*) ((i += 2)) ;; *) ((i += 1)) ;; esac
  done
else
  problems+=("could not read the scratch worktree status")
fi

((${#problems[@]} == 0)) || fail "${problems[@]}"
echo "Sync PR matches standards main@$STANDARDS_SHA exactly, the commit it was made from."
