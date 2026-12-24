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

record_failure() {
  printf '%s\n' "$1" >>"$failures"
}

die() {
  record_failure "$1"
  printf 'relock.sh: %s\n' "$2" >&2
  exit 1
}

emit_output() {
  printf '%s=%s\n' "$1" "$2" >>"$out_file"
}

finish() {
  [[ ! -s "$failures" ]] ||
    emit_output failure-classes "$(sort -u -- "$failures" | paste -sd ' ' -)"
  rm -rf -- "${scratch:?}"
}

install_actions_lock() {
  [[ -z "$lock_bin" ]] || return 0
  URL="https://github.com/github/gh-actions-lock/releases/download/v${RELOCK_VERSION:?}/linux-amd64" \
    SHA256="${RELOCK_SHA256:?}" \
    URL_ARM64="https://github.com/github/gh-actions-lock/releases/download/v${RELOCK_VERSION:?}/linux-arm64" \
    SHA256_ARM64="${RELOCK_SHA256_ARM64:-}" \
    BIN=gh-actions-lock \
    bash "$script_dir/../_shared/install-release.sh" ||
    die tool-failure "failed to install gh-actions-lock $RELOCK_VERSION"
  lock_bin="${RUNNER_TEMP%/}/ci-workflows/bin/gh-actions-lock"
}

copy_without_links() {
  {
    rm -rf -- "${scratch:?}/tree" &&
      cp -R -- "$root" "$scratch/tree" &&
      find "$scratch/tree" -type l -delete &&
      cp -- "$1" "$scratch/tree/$lockfile" &&
      cd "$scratch/tree"
  } 2>&3 || die tool-failure "could not copy the target to a scratch directory"
}

keep_lock_as() {
  cp -- "$lockfile" "$scratch/$1" 2>&3 ||
    die tool-failure "could not copy the lock to a scratch directory"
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
    die lock-mismatch "could not set aside an official action"
}

classify_committed() {
  node "$script_dir/rewritten-tags.cjs" classify \
    "$lockfile" "$scratch/findings" "$repository" "$policy" \
    "$scratch/aside" "$scratch/drifted" 2>&3
}

run_lock_tool() {
  local status=0
  "$lock_bin" "$@" >"$scratch/findings" 2>&3 || status=$?
  cat -- "$scratch/findings" >&3
  return "$status"
}

relock_tree() {
  run_lock_tool --no-narrow --no-interactive --json=valid,findings -- "$@"
}

verify_tree() {
  run_lock_tool --verify --json=valid,findings -- "$@"
}

tool_failure_classes() {
  jq -r '
    def class:
      if .retryable or (.category | IN("reachability-unknown", "ancestry-unknown")) then "api-error"
      elif .category | IN("ref-missing", "repo-unavailable") then "missing-ref"
      elif .category | IN("invalid-workflow", "local-action", "invalid-self-repository-ref") then "invalid-workflow"
      elif .category | IN("unreachable-pin", "tag-commit-mismatch", "misleading-sha", "repo-replaced") then "untrusted-tag"
      else "lock-mismatch"
      end;
    [.findings[] | select(.severity == "error") | class] | unique
    | if length > 1 then . - ["lock-mismatch"] else . end
    | .[]
  ' <"$scratch/findings" 2>&3 | grep . || echo tool-failure
}

accept_changes() {
  local status=0
  node "$script_dir/lock-changes.cjs" "$@" >"$scratch/changes" 2>&1 || status=$?
  cat -- "$scratch/changes" >&3
  return "$status"
}

change_failure_class() {
  if grep -qF 'the locks could not be compared' "$scratch/changes"; then
    echo api-error
  else
    echo untrusted-tag
  fi
}

replace_lock() {
  local next=""
  trap 'rm -f -- ${next:+"$next"}' EXIT
  cd -- "$root" 2>&3 || die tool-failure "could not return to the target"
  rm -rf -- "${scratch:?}/tree"
  {
    next="$(mktemp -- "$root/$lockfile.XXXXXX")" &&
      cp -- "$scratch/$1" "$next" &&
      cp -- "$scratch/$2" "$scratch/base" &&
      mv -fT -- "$next" "$root/$lockfile"
  } 2>&3 || die tool-failure "could not replace $lockfile; left unchanged"
}

report_once() {
  grep -qxF -- "$1" "$scratch/reported" || {
    emit_output "$1" true
    printf '%s\n' "$1" >>"$scratch/reported"
  }
}

verify_committed() {
  copy_without_links "$root/$lockfile"
  if verify_tree "${workflows[@]}"; then
    keep_lock_as base
    return 0
  fi
  classify_committed ||
    die "$(tool_failure_classes)" "the committed lock does not verify; left unchanged"
  stage "$root/$lockfile"
  if [[ -s "$scratch/drifted" ]]; then
    hide_uses "$(head -n 1 -- "$scratch/drifted")" ||
      die lock-mismatch "could not set aside a drifted lock entry"
  fi
  relock_tree "${workflows[@]}" ||
    die "$(tool_failure_classes)" "could not set aside an official action"
  verify_tree "${workflows[@]}" ||
    die "$(tool_failure_classes)" "the committed lock does not verify; left unchanged"
  if [[ -s "$scratch/drifted" ]]; then
    keep_lock_as without_drifted
    stage "$scratch/without_drifted"
    relock_tree "${workflows[@]}" ||
      die "$(tool_failure_classes)" "could not re-lock a drifted lock entry; left unchanged"
    verify_tree "${workflows[@]}" ||
      die "$(tool_failure_classes)" "the recovered lock does not verify; left unchanged"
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
  record_failure untrusted-tag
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
      record_failure tool-failure
      : >"$scratch/unreported"
    fi
  } >"$scratch/report" || die tool-failure "could not record what advanced"
  while IFS= read -r name; do
    report_once "$name"
  done <"$scratch/report"
}

# Only a run without --relock keeps the locked commit of every other branch and partial version:
# https://github.com/github/gh-actions-lock/blob/v0.5.1/docs/troubleshooting.md#ref-moved
advance_entry() {
  local entry="$1" uses="$2" held
  shift 2
  local -a official=()
  [[ -z "$policy" ]] || official=(--official "$policy" --wait)

  stage "$scratch/base"
  hide_uses "$uses" || die lock-mismatch "no workflow or action uses $entry, but the lock does"
  relock_tree "${workflows[@]}" ||
    die "$(tool_failure_classes)" "could not drop $entry from the lock"
  for held; do
    ! grep -qiF -- "$held" "$lockfile" ||
      die lock-mismatch "the lock still holds $entry after its uses were dropped"
  done
  keep_lock_as without

  stage "$scratch/without"
  relock_tree "${workflows[@]}" ||
    die "$(tool_failure_classes)" "could not lock $entry at its current head"
  keep_lock_as advanced

  stage "$scratch/advanced"
  verify_tree "${workflows[@]}" ||
    die "$(tool_failure_classes)" "the advanced lock does not verify; left unchanged"
  keep_lock_as complete
  if [[ -s "$scratch/aside" || -s "$scratch/waiting" ]]; then
    node "$script_dir/rewritten-tags.cjs" restore "$root/$lockfile" "$scratch/advanced" \
      "$scratch/aside" "$scratch/waiting" >"$scratch/complete" 2>&3 ||
      die tool-failure "could not restore the entries that stay; left unchanged"
    copy_without_links "$scratch/complete"
    "$lock_bin" --verify-local -- "${workflows[@]}" >&3 2>&1 ||
      die lock-mismatch "the restored lock does not cover its workflows; left unchanged"
  fi
  accept_changes "${official[@]}" --root "$scratch/tree" \
    "$root/$lockfile" "$scratch/complete" "$repository" ||
    die "$(change_failure_class)" "the advanced lock changes more than $entry; left unchanged"

  ! cmp -s -- "$scratch/complete" "$root/$lockfile" || return 0
  replace_lock complete advanced
  report_advance
}

# The tool fails when an unlisted ref's head differs from its locked commit, and reads nested uses only for unlisted refs:
# https://github.com/github/gh-actions-lock/blob/v0.5.1/internal/pin/plan.go#L112-L201
list_added_workflows_with_other_locked_refs() {
  local refs wf
  if [[ "$own" == true ]]; then
    refs="$(grep "^        - '" "$root/$lockfile" | grep -viF -- "'$repository@" | sort -u)" || return 0
  else
    refs="$(grep "^        - '" "$root/$lockfile" | sort -u)" || return 0
  fi
  {
    sed '/^workflows:/q' "$lockfile" &&
      for wf in "${added_workflows[@]}"; do
        printf "    '%s':\n%s\n" "$wf" "$refs"
      done &&
      sed '1,/^workflows:/d' "$lockfile"
  } >"$scratch/listed" && cp -- "$scratch/listed" "$lockfile"
}

relock_synced_workflows() {
  relock_tree "${all_workflows[@]}" ||
    die "$(tool_failure_classes)" "could not register the synced workflows in the lock"
  verify_tree "${all_workflows[@]}" ||
    die "$(tool_failure_classes)" "the lock with the synced workflows does not verify; left unchanged"
  keep_lock_as registered
  accept_changes --root "$scratch/tree" "$@" \
    "$root/$lockfile" "$scratch/registered" "$repository" ||
    die "$(change_failure_class)" "registering the synced workflows changed more than those workflow entries; left unchanged"

  ! cmp -s -- "$scratch/registered" "$root/$lockfile" || return 0
  replace_lock registered registered
  report_once changed
}

drop_workflow_from_lock() {
  {
    entry="    '$1':" awk '
      index($0, ENVIRON["entry"]) == 1 { dropping = 1; next }
      dropping && /^        / { next }
      { dropping = 0; print }
    ' "$lockfile" >"$scratch/listed" && cp -- "$scratch/listed" "$lockfile"
  } 2>&3 || die tool-failure "could not drop a workflow from the lock"
}

list_changed_workflows() {
  jq -r '.findings[] | select(.severity == "error" and (.category | IN("stale", "not-pinned"))) | .workflow // empty' \
    <"$scratch/findings" 2>&3 |
    { grep -xF -f <(printf '%s\n' "$managed_raw" | sed '/^$/d') || true; } | sort -u
}

relist_changed_workflows() {
  local wf own=false
  local -a added_workflows=() changed_args=()
  [[ -n "$managed_raw" ]] || return 0
  install_actions_lock
  copy_without_links "$root/$lockfile"
  ! run_lock_tool --verify-local --json=valid,findings -- "${workflows[@]}" || return 0
  mapfile -t added_workflows < <(list_changed_workflows)
  ((${#added_workflows[@]} > 0)) || return 0
  for wf in "${added_workflows[@]}"; do
    drop_workflow_from_lock "$wf"
    changed_args+=(--changed-workflow "$wf")
  done
  list_added_workflows_with_other_locked_refs 2>&3 ||
    die tool-failure "could not list the changed workflows in the lock"
  relock_tree "${workflows[@]}" ||
    die "$(tool_failure_classes)" "could not update the changed workflows in the lock"
  run_lock_tool --verify-local --json=valid,findings -- "${workflows[@]}" ||
    die lock-mismatch "the lock does not match the changed workflows; left unchanged"
  keep_lock_as relisted
  [[ -z "$policy" ]] || changed_args+=(--official "$policy" --wait)
  accept_changes --root "$scratch/tree" "${changed_args[@]}" \
    "$root/$lockfile" "$scratch/relisted" "$repository" ||
    die "$(change_failure_class)" "updating the changed workflows changed more than their entries; left unchanged"
  replace_lock relisted relisted
  report_once changed
}

drop_retired_workflows() {
  ((${#retired_workflows[@]} > 0)) || return 0
  prepare_tool
  local wf
  local -a all_workflows=("${workflows[@]}") retired_args=()

  stage "$root/$lockfile"
  for wf in "${retired_workflows[@]}"; do
    retired_args+=(--retired-workflow "$wf")
    drop_workflow_from_lock "$wf"
  done
  [[ -z "$policy" ]] || retired_args+=(--official "$policy" --wait)
  relock_synced_workflows "${retired_args[@]}"
}

register_added_workflows() {
  ((${#added_workflows[@]} > 0)) || return 0
  prepare_tool
  local wf
  local -a all_workflows=("${workflows[@]}" "${added_workflows[@]}")
  local -a added_args=()
  for wf in "${added_workflows[@]}"; do
    added_args+=(--added-workflow "$wf")
  done

  stage "$root/$lockfile"
  list_added_workflows_with_other_locked_refs 2>&3 ||
    die tool-failure "could not list newly synced workflows in the lock"
  relock_synced_workflows "${added_args[@]}"
}

register_while_own_head_may_move() {
  if [[ "$own_reached_head" == true ]]; then
    if (
      failures=/dev/null
      register_added_workflows
    ) 2>&3; then return 0; fi
    advance_own
  fi
  (register_added_workflows)
}

advance_own() {
  prepare_tool
  if ! grep -qiF -- "$repository@" "$scratch/base"; then
    printf 'relock.sh: %s uses an official action that stays; left unchanged\n' "$repository" >&2
    return 0
  fi
  if (advance_entry "$repository" "uses:[[:space:]]+[\"']?${repository}[/@]" "$repository@"); then
    own_reached_head=true
  else
    failed=1
  fi
}

classify_official() {
  official_tags classify "$policy" "$lockfile" >"$scratch/classes" || {
    printf 'relock.sh: could not read an official action tag, release or repository; the entries it could read still move\n' >&2
    record_failure api-error
    failed=1
  }
  { grep -E '^(wait|stuck)'$'\t' "$scratch/classes" || true; } | cut -f2 >"$scratch/waiting"
  { grep '^move'$'\t' "$scratch/classes" || true; } | cut -f2 >"$scratch/moved"
  ! grep -q '^wait' "$scratch/classes" ||
    echo "::notice::An official action's release, or the commit it names, is younger than the policy's wait. Its entry moves on a later run." >&2
  if grep -q '^stuck' "$scratch/classes"; then
    echo "::error::An official action stays as committed: no published release names the commit its tag names, no push to its default or a protected releases/* branch dates that commit, or its repository is not the one the lock records. A person has to check it." >&2
    record_failure untrusted-tag
    failed=1
  fi
}

advance_keys() {
  local pattern key
  local -a held=()
  pattern="$(official_tags pattern "$policy" "$scratch/base" "$@")" ||
    die tool-failure "could not read the lock's official actions"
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
    record_failure api-error
    failed=1
    return 0
  }
  mapfile -t keys <"$scratch/pending"
  ((${#keys[@]} > 0)) || return 0
  if ((${#keys[@]} > 1)) && (
    failures=/dev/null
    advance_keys "${keys[@]}"
  ) 2>&3; then return 0; fi
  for key in "${keys[@]}"; do
    (advance_keys "$key") || failed=1
  done
}

run_advance() {
  local policy="${RELOCK_OFFICIAL_POLICY:-}" own=false own_reached_head=false failed=0
  local advance_own_flag="${RELOCK_ADVANCE_OWN:-true}"
  local managed_raw="${RELOCK_MANAGED_WORKFLOWS:-}" retired_raw="${RELOCK_RETIRED_WORKFLOWS:-}" wf
  if [[ "$advance_own_flag" != "true" && "$advance_own_flag" != "false" ]]; then
    emit_output failure-classes tool-failure
    printf 'relock.sh: RELOCK_ADVANCE_OWN must be true or false, got %s\n' "$advance_own_flag" >&2
    exit 1
  fi
  if [[ "$advance_own_flag" == "true" && -f "$lockfile" ]] && grep -qiF "$repository@" "$lockfile"; then own=true; fi
  if [[ ! -f "$lockfile" ]] || [[ "$own" == false && -z "$policy" && -z "$managed_raw$retired_raw" ]]; then
    emit_output changed false
    return 0
  fi
  root="$(pwd -P)"
  scratch="$(mktemp -d "$patch_dir/advance-lock.XXXXXX")"
  failures="$scratch/failures"
  : >"$failures"
  trap finish EXIT
  [[ "$(realpath -- "$lockfile")" == "$root/$lockfile" ]] ||
    die lock-mismatch "$lockfile is reached through a symlink; left unchanged"
  export RELOCK_API_CACHE="$scratch/api.json"
  if [[ "${RELOCK_SHOW_DETAILS:-false}" == "true" ]]; then exec 3>&2; else exec 3>/dev/null; fi
  local names
  names="$(node "$script_dir/read-lock.cjs" "$lockfile" 2>&3)" ||
    die lock-mismatch "$lockfile is not one gh-actions-lock writes, or it names a file outside .github/workflows"
  local -a workflows=() added_workflows=() retired_workflows=()
  declare -A existing_wf=()
  while IFS= read -r wf; do
    existing_wf["$wf"]=1
    if [[ ! -e "$root/$wf" ]] && grep -qxF -- "$wf" <<<"$retired_raw"; then
      retired_workflows+=("$wf")
    else
      workflows+=("$wf")
    fi
  done <<<"$names"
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
  keep_lock_as committed
  : >"$scratch/aside"
  : >"$scratch/drifted"
  : >"$scratch/waiting"
  : >"$scratch/moved"
  : >"$scratch/reported"
  (relist_changed_workflows) || failed=1
  if [[ "$own" == false && -z "$policy" ]] &&
    ((${#added_workflows[@]} + ${#retired_workflows[@]} == 0)); then
    ! cmp -s -- "$scratch/committed" "$lockfile" || emit_output changed false
    return "$failed"
  fi
  if [[ -n "$policy" ]] && ! official_tags check "$policy"; then
    printf 'relock.sh: could not read the publisher policy; no official action moves\n' >&2
    record_failure tool-failure
    policy=""
    failed=1
  fi

  [[ -z "$policy" ]] || classify_official
  (drop_retired_workflows) || failed=1
  [[ "$own" == false ]] || advance_own
  if ((${#added_workflows[@]} > 0)); then
    if register_while_own_head_may_move; then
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
