#!/usr/bin/env bash
# shellcheck disable=SC2310 # Helpers report failures via return status under explicit || die guards.
set -euo pipefail
shopt -s inherit_errexit

lock_bin="${RELOCK_LOCK_BIN:-}"
lockfile="${RELOCK_LOCKFILE:-.github/workflows/actions.lock}"
repository="${RELOCK_REPOSITORY:-melodic-software/ci-workflows}"
out_file="${GITHUB_OUTPUT:-/dev/null}"
patch_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() {
  local rc="$1"
  shift
  printf 'relock.sh: %s\n' "$*" >&2
  exit "$rc"
}

emit_output() {
  printf '%s=%s\n' "$1" "$2" >>"$out_file"
}

install_actions_lock() {
  [[ -z "$lock_bin" ]] || return 0
  URL="https://github.com/github/gh-actions-lock/releases/download/v${RELOCK_VERSION:?}/linux-amd64" \
    SHA256="${RELOCK_SHA256:?}" \
    URL_ARM64="https://github.com/github/gh-actions-lock/releases/download/v${RELOCK_VERSION:?}/linux-arm64" \
    SHA256_ARM64="${RELOCK_SHA256_ARM64:-}" \
    BIN=gh-actions-lock \
    bash "$script_dir/../_shared/install-release.sh" ||
    die 1 "failed to install gh-actions-lock $RELOCK_VERSION"
  lock_bin="${RUNNER_TEMP%/}/ci-workflows/bin/gh-actions-lock"
}

copy_without_links() {
  {
    rm -rf -- "${scratch:?}/tree" &&
      cp -R -- "$root" "$scratch/tree" &&
      find "$scratch/tree" -type l -delete &&
      cp -- "$1" "$scratch/tree/$lockfile" &&
      cd "$scratch/tree"
  } 2>&3 || die 1 "could not copy the target to a scratch directory"
}

keep_lock_as() {
  cp -- "$lockfile" "$scratch/$1" 2>&3 ||
    die 1 "could not copy the lock to a scratch directory"
}

hide_uses() {
  { grep -rlZiE --include='*.yml' --include='*.yaml' -- "$1" . |
    xargs -r -0 sed -Ei -e "s#$1#not-&#I" --; } 2>&3
}

official_tags() {
  node "$script_dir/official-tags.cjs" "$@" 2>&3
}

stage() {
  copy_without_links "$1"
  [[ ! -s "$scratch/aside" ]] || hide_uses "$(head -n 1 -- "$scratch/aside")" ||
    die 1 "could not set aside an official action"
}

classify_committed() {
  node "$script_dir/rewritten-tags.cjs" classify \
    "$lockfile" "$scratch/findings" "$repository" "$policy" \
    "$scratch/aside" "$scratch/drifted" 2>&3
}

verify_committed() {
  copy_without_links "$root/$lockfile"
  if "$lock_bin" --verify --json=valid,findings -- "${workflows[@]}" >"$scratch/findings" 2>&3; then
    keep_lock_as base
    return 0
  fi
  cat -- "$scratch/findings" >&3
  classify_committed ||
    die 1 "the committed lock does not verify; left unchanged"
  stage "$root/$lockfile"
  if [[ -s "$scratch/drifted" ]]; then
    hide_uses "$(head -n 1 -- "$scratch/drifted")" ||
      die 1 "could not set aside a drifted lock entry"
  fi
  "$lock_bin" --no-narrow --no-interactive -- "${workflows[@]}" >&3 2>&1 ||
    die 1 "could not set aside an official action"
  "$lock_bin" --verify -- "${workflows[@]}" >&3 2>&1 ||
    die 1 "the committed lock does not verify; left unchanged"
  if [[ -s "$scratch/drifted" ]]; then
    keep_lock_as without_drifted
    stage "$scratch/without_drifted"
    "$lock_bin" --no-narrow --no-interactive -- "${workflows[@]}" >&3 2>&1 ||
      die 1 "could not re-lock a drifted lock entry; left unchanged"
    "$lock_bin" --verify -- "${workflows[@]}" >&3 2>&1 ||
      die 1 "the recovered lock does not verify; left unchanged"
  fi
  keep_lock_as base
}

prepare_tool() {
  [[ -z "${prepared:-}" ]] || return 0
  install_actions_lock
  (verify_committed) || exit 1
  prepared=true
  [[ -s "$scratch/aside" ]] || return 0
  echo "::error::An official action's locked commit is not what its tag names, or not in the tag's history: the tag was moved or deleted, or this lock was edited. Check the locked commit first, then the tag's. Its entry stays as committed; the other entries still move." >&2
  failed=1
}

report_advance() {
  local name
  {
    echo changed
    if [[ -z "$policy" ]]; then
      echo ci-workflows-advanced
    elif official_tags kinds "$policy" "$scratch/committed" "$scratch/complete" "$repository" \
      >"$scratch/kinds"; then
      sed 's/$/-advanced/' -- "$scratch/kinds"
    else
      printf 'relock.sh: could not tell which kinds of entry advanced\n' >&2
      : >"$scratch/unreported"
    fi
  } >"$scratch/report" || die 1 "could not record what advanced"
  while IFS= read -r name; do
    grep -qxF -- "$name" "$scratch/reported" || {
      emit_output "$name" true
      printf '%s\n' "$name" >>"$scratch/reported"
    }
  done <"$scratch/report"
}

# Only a run without --relock keeps the locked commit of every other branch and partial version:
# https://github.com/github/gh-actions-lock/blob/v0.5.1/docs/troubleshooting.md#ref-moved
advance_entry() {
  local entry="$1" uses="$2" held next=""
  shift 2
  local -a official=()
  [[ -z "$policy" ]] || official=(--official "$policy" --wait)
  trap 'rm -f -- ${next:+"$next"}' EXIT

  stage "$scratch/base"
  hide_uses "$uses" || die 1 "no workflow or action uses $entry, but the lock does"
  "$lock_bin" --no-narrow --no-interactive -- "${workflows[@]}" >&3 2>&1 ||
    die 1 "could not drop $entry from the lock"
  for held; do
    ! grep -qiF -- "$held" "$lockfile" ||
      die 1 "the lock still holds $entry after its uses were dropped"
  done
  keep_lock_as without

  stage "$scratch/without"
  "$lock_bin" --no-narrow --no-interactive -- "${workflows[@]}" >&3 2>&1 ||
    die 1 "could not lock $entry at its current head"
  keep_lock_as advanced

  stage "$scratch/advanced"
  "$lock_bin" --verify -- "${workflows[@]}" >&3 2>&1 ||
    die 1 "the advanced lock does not verify; left unchanged"
  keep_lock_as complete
  if [[ -s "$scratch/aside" || -s "$scratch/waiting" ]]; then
    node "$script_dir/rewritten-tags.cjs" restore "$root/$lockfile" "$scratch/advanced" \
      "$scratch/aside" "$scratch/waiting" >"$scratch/complete" 2>&3 ||
      die 1 "could not restore the entries that stay; left unchanged"
    copy_without_links "$scratch/complete"
    "$lock_bin" --verify-local -- "${workflows[@]}" >&3 2>&1 ||
      die 1 "the restored lock does not cover its workflows; left unchanged"
  fi
  node "$script_dir/lock-changes.cjs" "${official[@]}" --root "$scratch/tree" \
    "$root/$lockfile" "$scratch/complete" "$repository" >&3 2>&1 ||
    die 1 "the advanced lock changes more than $entry; left unchanged"

  ! cmp -s -- "$scratch/complete" "$root/$lockfile" || return 0
  cd -- "$root" 2>&3 || die 1 "could not return to the target"
  rm -rf -- "${scratch:?}/tree"
  {
    next="$(mktemp -- "$root/$lockfile.XXXXXX")" &&
      cp -- "$scratch/complete" "$next" &&
      cp -- "$scratch/advanced" "$scratch/base" &&
      mv -fT -- "$next" "$root/$lockfile"
  } 2>&3 || die 1 "could not replace $lockfile; left unchanged"
  report_advance
}

# The tool fails when an unlisted ref's head differs from its locked commit, and reads nested uses only for unlisted refs:
# https://github.com/github/gh-actions-lock/blob/v0.5.1/internal/pin/plan.go#L112-L201
list_added_workflows_with_other_locked_refs() {
  local refs wf
  refs="$(grep "^        - '" "$lockfile" | grep -viF -- "'$repository@" | sort -u)" || return 0
  {
    sed '/^workflows:/q' "$lockfile" &&
      for wf in "${added_workflows[@]}"; do
        printf "    '%s':\n%s\n" "$wf" "$refs"
      done &&
      sed '1,/^workflows:/d' "$lockfile"
  } >"$scratch/listed" && cp -- "$scratch/listed" "$lockfile"
}

register_added_workflows() {
  ((${#added_workflows[@]} > 0)) || return 0
  prepare_tool
  local next="" wf
  local -a all_workflows=("${workflows[@]}" "${added_workflows[@]}")
  local -a added_args=()
  for wf in "${added_workflows[@]}"; do
    added_args+=(--added-workflow "$wf")
  done
  trap 'rm -f -- ${next:+"$next"}' EXIT

  stage "$root/$lockfile"
  list_added_workflows_with_other_locked_refs 2>&3 ||
    die 1 "could not list newly synced workflows in the lock"
  "$lock_bin" --no-narrow --no-interactive -- "${all_workflows[@]}" >&3 2>&1 ||
    die 1 "could not register newly synced workflows in the lock"
  "$lock_bin" --verify -- "${all_workflows[@]}" >&3 2>&1 ||
    die 1 "the lock with newly synced workflows does not verify; left unchanged"
  keep_lock_as registered
  node "$script_dir/lock-changes.cjs" --root "$scratch/tree" "${added_args[@]}" \
    "$root/$lockfile" "$scratch/registered" "$repository" >&3 2>&1 ||
    die 1 "registering newly synced workflows changed more than those workflow entries; left unchanged"

  if ! cmp -s -- "$scratch/registered" "$root/$lockfile"; then
    cd -- "$root" 2>&3 || die 1 "could not return to the target"
    rm -rf -- "${scratch:?}/tree"
    {
      next="$(mktemp -- "$root/$lockfile.XXXXXX")" &&
        cp -- "$scratch/registered" "$next" &&
        cp -- "$scratch/registered" "$scratch/base" &&
        mv -fT -- "$next" "$root/$lockfile"
    } 2>&3 || die 1 "could not replace $lockfile; left unchanged"
    if ! grep -qxF -- changed "$scratch/reported"; then
      emit_output changed true
      printf 'changed\n' >>"$scratch/reported"
    fi
  fi
}

advance_own() {
  prepare_tool
  if ! grep -qiF -- "$repository@" "$scratch/base"; then
    printf 'relock.sh: %s uses an official action that stays; left unchanged\n' "$repository" >&2
    return 0
  fi
  (advance_entry "$repository" "uses:[[:space:]]+[\"']?${repository}[/@]" "$repository@") ||
    failed=1
}

classify_official() {
  official_tags classify "$policy" "$lockfile" >"$scratch/classes" || {
    printf 'relock.sh: could not read an official action tag, release or repository; the entries it could read still move\n' >&2
    failed=1
  }
  { grep -E '^(wait|stuck)'$'\t' "$scratch/classes" || true; } | cut -f2 >"$scratch/waiting"
  { grep '^move'$'\t' "$scratch/classes" || true; } | cut -f2 >"$scratch/moved"
  ! grep -q '^wait' "$scratch/classes" ||
    echo "::notice::An official action's release, or the commit it names, is younger than the policy's wait. Its entry moves on a later run." >&2
  if grep -q '^stuck' "$scratch/classes"; then
    echo "::error::An official action stays as committed: no published release names the commit its tag names, no push to its default or a protected releases/* branch dates that commit, or its repository is not the one the lock records. A person has to check it." >&2
    failed=1
  fi
}

advance_keys() {
  local pattern key
  local -a held=()
  pattern="$(official_tags pattern "$policy" "$scratch/base" "$@")" ||
    die 1 "could not read the lock's official actions"
  for key; do held+=("'$key'"); done
  advance_entry "an official action" "$pattern" "${held[@]}"
}

advance_official() {
  local key
  local -a keys=() moved=()
  [[ -s "$scratch/moved" ]] || return 0
  prepare_tool
  while IFS= read -r key; do
    grep -qxF -- "$key" < <(tail -n +2 -- "$scratch/aside") || moved+=("$key")
  done <"$scratch/moved"
  ((${#moved[@]} > 0)) || return 0
  official_tags pending "$policy" "$scratch/base" "${moved[@]}" >"$scratch/pending" || {
    printf 'relock.sh: could not read an official action tag\n' >&2
    failed=1
    return 0
  }
  mapfile -t keys <"$scratch/pending"
  ((${#keys[@]} > 0)) || return 0
  if ((${#keys[@]} > 1)) && (advance_keys "${keys[@]}") 2>&3; then return 0; fi
  for key in "${keys[@]}"; do
    (advance_keys "$key") || failed=1
  done
}

run_advance() {
  local policy="${RELOCK_OFFICIAL_POLICY:-}" own=false failed=0
  local managed_raw="${RELOCK_MANAGED_WORKFLOWS:-}" wf
  if [[ -f "$lockfile" ]] && grep -qiF "$repository@" "$lockfile"; then own=true; fi
  if [[ ! -f "$lockfile" ]] || [[ "$own" == false && -z "$policy" && -z "$managed_raw" ]]; then
    emit_output changed false
    return 0
  fi
  root="$(pwd -P)"
  [[ "$(realpath -- "$lockfile")" == "$root/$lockfile" ]] ||
    die 1 "$lockfile is reached through a symlink; left unchanged"
  scratch="$(mktemp -d "$patch_dir/advance-lock.XXXXXX")"
  trap 'rm -rf -- "${scratch:?}"' EXIT
  export RELOCK_API_CACHE="$scratch/api.json"
  if [[ "${RELOCK_SHOW_DETAILS:-false}" == "true" ]]; then exec 3>&2; else exec 3>/dev/null; fi
  local names
  names="$(node "$script_dir/read-lock.cjs" "$lockfile" 2>&3)" ||
    die 1 "$lockfile is not one gh-actions-lock writes, or it names a file outside .github/workflows"
  local -a workflows added_workflows=()
  mapfile -t workflows <<<"$names"
  declare -A existing_wf=()
  for wf in "${workflows[@]}"; do
    existing_wf["$wf"]=1
  done
  if [[ -n "$managed_raw" ]]; then
    while IFS= read -r wf; do
      [[ -n "$wf" ]] || continue
      [[ "$wf" =~ ^\.github/workflows/[^/]+\.ya?ml$ ]] || continue
      [[ -z "${existing_wf[$wf]+x}" ]] || continue
      [[ -f "$root/$wf" && ! -L "$root/$wf" ]] || continue
      added_workflows+=("$wf")
      existing_wf["$wf"]=1
    done <<<"$managed_raw"
  fi
  if [[ "$own" == false && -z "$policy" && "${#added_workflows[@]}" -eq 0 ]]; then
    emit_output changed false
    return 0
  fi
  keep_lock_as committed
  : >"$scratch/aside"
  : >"$scratch/drifted"
  : >"$scratch/waiting"
  : >"$scratch/moved"
  : >"$scratch/reported"
  if [[ -n "$policy" ]] && ! official_tags check "$policy"; then
    printf 'relock.sh: could not read the publisher policy; no official action moves\n' >&2
    policy=""
    failed=1
  fi

  [[ -z "$policy" ]] || classify_official
  [[ "$own" == false ]] || advance_own
  if ((${#added_workflows[@]} > 0)); then
    if (register_added_workflows); then
      workflows+=("${added_workflows[@]}")
    else
      failed=1
    fi
  fi
  [[ -z "$policy" ]] || advance_official

  ! cmp -s -- "$scratch/committed" "$lockfile" || emit_output changed false
  [[ ! -e "$scratch/unreported" ]] || failed=1
  return "$failed"
}

run_advance
