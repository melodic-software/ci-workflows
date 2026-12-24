#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit
lock_changes_token="${LOCK_CHANGES_TOKEN:-}"
unset LOCK_CHANGES_TOKEN

: "${REPOSITORY:?REPOSITORY is required}"
: "${BASE_REF:?BASE_REF is required}"
: "${HEAD_REF:?HEAD_REF is required}"
: "${STANDARDS_ROOT:?STANDARDS_ROOT is required}"
STANDARDS_SHA="$(git -C "$STANDARDS_ROOT" rev-parse HEAD 2>/dev/null)" || STANDARDS_SHA=""
actions="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=../download-standards/lib.sh
source "$actions/download-standards/lib.sh"
# shellcheck source=lib.sh
source "$actions/check-managed-files/lib.sh"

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

check_lock_only_advances() {
  local base changes change history="$scratch/ci-workflows.git"
  local policy=components/dependabot-policy/policy.json
  git -C "$STANDARDS_ROOT" show "main:$policy" >"$scratch/policy.json" ||
    fail "could not read $policy of standards main"
  if ! base="$(git merge-base "$BASE_REF" "$HEAD_REF")" ||
    ! git show "$base:$1" >"$scratch/lock.base" ||
    ! git show "$HEAD_REF:$1" >"$scratch/lock.head"; then
    fail "could not read $1 at the merge base and the head"
  fi
  local meta mode type object file sources="$scratch/lock-sources"
  git ls-tree -r -z "$HEAD_REF" -- .github >"$scratch/lock-tree" ||
    fail "could not list .github at the head"
  while IFS=$'\t' read -r -d '' meta file; do
    read -r mode type object <<<"$meta"
    [[ "$mode" =~ ^1006[0-9]{2}$ && "$type" == blob && "$file" =~ \.ya?ml$ ]] || continue
    if ! mkdir -p "$sources/${file%/*}" ||
      ! git cat-file blob "$object" >"$sources/$file"; then
      fail "could not read $file at the head"
    fi
  done <"$scratch/lock-tree"
  git init --quiet --bare "$history"
  standards_retry "git fetch of ci-workflows main" git -C "$history" fetch --quiet --no-tags \
    --filter=tree:0 https://github.com/melodic-software/ci-workflows.git main
  local -a extra_args=()
  local wf
  for wf in "${added_managed_workflows[@]}"; do
    extra_args+=(--added-workflow "$wf")
  done
  for wf in "${changed_managed_workflows[@]}"; do
    extra_args+=(--changed-workflow "$wf")
  done
  for wf in "${deleted_retired_paths[@]}"; do
    extra_args+=(--retired-workflow "$wf")
  done
  if ! changes="$(GH_TOKEN="$lock_changes_token" node "$actions/repin-actions-lock/lock-changes.cjs" \
    --official "$scratch/policy.json" --wait \
    --root "$sources" "${extra_args[@]}" \
    "$scratch/lock.base" "$scratch/lock.head" melodic-software/ci-workflows "$history")"; then
    while IFS= read -r change; do
      problems+=("$1: $change")
    done <<<"${changes:-could not be compared with the merge base}"
  fi
}

git diff --name-status -z --no-renames "$BASE_REF...$HEAD_REF" >"$scratch/diff" ||
  fail "could not diff $BASE_REF...$HEAD_REF"
mapfile -d '' -t diff_fields <"$scratch/diff"
lock_modified=false
added_managed_workflows=()
changed_managed_workflows=()
deleted_retired_paths=()
i=0
while ((i < ${#diff_fields[@]})); do
  status="${diff_fields[i]}"
  path="${diff_fields[i + 1]}"
  ((i += 2))
  case "$status" in
    M)
      if [[ "$path" == .github/workflows/actions.lock ]]; then
        lock_modified=true
      elif [[ -z "${managed_set[$path]+x}" ]]; then
        problems+=("$path: not a managed destination for $REPOSITORY")
      elif [[ "$path" =~ ^\.github/workflows/[^/]+\.ya?ml$ ]]; then
        changed_managed_workflows+=("$path")
      fi
      ;;
    A)
      if [[ -z "${managed_set[$path]+x}" ]]; then
        problems+=("$path: not a managed destination for $REPOSITORY")
      elif [[ "$path" =~ ^\.github/workflows/[^/]+\.ya?ml$ ]]; then
        added_managed_workflows+=("$path")
      fi
      ;;
    D)
      if [[ -n "${retired_set[$path]+x}" ]]; then
        deleted_retired_paths+=("$path")
      else
        problems+=("$path: deleted; sync never deletes")
      fi
      ;;
    *) problems+=("$path: change type $status; sync only adds or modifies files") ;;
  esac
done
if [[ "$lock_modified" == true ]]; then
  check_lock_only_advances .github/workflows/actions.lock
fi

GIT_LFS_SKIP_SMUDGE=1 git worktree add --quiet --detach "$worktree" "$HEAD_REF" ||
  fail "could not check out $HEAD_REF into a scratch worktree"

if ! bash "$engine" apply --source-root "$STANDARDS_ROOT" \
  --target "${REPOSITORY,,}" --target-root "$worktree" >/dev/null; then
  problems+=("sync-manifest apply at $STANDARDS_SHA failed on the PR head")
elif ! GIT_LFS_SKIP_SMUDGE=1 git -C "$worktree" -c core.fileMode=true status --porcelain -z \
  --untracked-files=all --ignored=matching >"$scratch/status"; then
  problems+=("could not read the scratch worktree status")
else
  mapfile -d '' -t status_fields <"$scratch/status"
  i=0
  while ((i < ${#status_fields[@]})); do
    entry="${status_fields[i]}"
    problems+=("${entry:3}: differs from apply at $STANDARDS_SHA (${entry:0:2})")
    # A staged rename or copy carries its source path as the next field:
    # https://git-scm.com/docs/git-status#_porcelain_format_version_1
    case "$entry" in R* | C*) ((i += 2)) ;; *) ((i += 1)) ;; esac
  done
fi

((${#problems[@]} == 0)) || fail "${problems[@]}"
echo "Sync PR matches standards main@$STANDARDS_SHA exactly, the commit it was made from."
