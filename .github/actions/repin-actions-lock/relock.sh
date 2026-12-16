#!/usr/bin/env bash
set -euo pipefail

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
    SHA256="${RELOCK_SHA256:?}" BIN=gh-actions-lock \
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

# Only a run without --relock keeps the locked commit of every other branch and partial version:
# https://github.com/github/gh-actions-lock/blob/v0.5.1/docs/troubleshooting.md#ref-moved
run_advance() {
  if [[ ! -f "$lockfile" ]] || ! grep -qiF "$repository@" "$lockfile"; then
    emit_output changed false
    return 0
  fi
  root="$(pwd -P)"
  [[ "$(realpath -- "$lockfile")" == "$root/$lockfile" ]] ||
    die 1 "$lockfile is reached through a symlink; left unchanged"
  scratch="$(mktemp -d "$patch_dir/advance-lock.XXXXXX")"
  next=""
  trap 'rm -rf -- "${scratch:?}" ${next:+"$next"}' EXIT
  if [[ "${RELOCK_SHOW_DETAILS:-false}" == "true" ]]; then exec 3>&2; else exec 3>/dev/null; fi
  local names
  names="$(node "$script_dir/read-lock.cjs" "$lockfile" 2>&3)" ||
    die 1 "$lockfile is not one gh-actions-lock writes, or it names a file outside .github/workflows"
  local -a workflows
  mapfile -t workflows <<<"$names"
  local uses="uses:[[:space:]]+[\"']?${repository}[/@]"

  install_actions_lock
  copy_without_links "$root/$lockfile"
  "$lock_bin" --verify -- "${workflows[@]}" >&3 2>&1 ||
    die 1 "the committed lock does not verify; left unchanged"

  { grep -rlZiE --include='*.yml' --include='*.yaml' -- "$uses" . |
    xargs -r -0 sed -Ei -e "s#$uses#not-&#I" --; } 2>&3 ||
    die 1 "no workflow or action uses $repository, but the lock does"
  "$lock_bin" --no-narrow --no-interactive -- "${workflows[@]}" >&3 2>&1 ||
    die 1 "could not drop $repository from the lock"
  ! grep -qiF "$repository@" "$lockfile" ||
    die 1 "the lock still holds $repository after its uses were dropped"
  cp -- "$lockfile" "$scratch/without"

  copy_without_links "$scratch/without"
  "$lock_bin" --no-narrow --no-interactive -- "${workflows[@]}" >&3 2>&1 ||
    die 1 "could not lock $repository at its current head"
  cp -- "$lockfile" "$scratch/advanced"

  copy_without_links "$scratch/advanced"
  "$lock_bin" --verify -- "${workflows[@]}" >&3 2>&1 ||
    die 1 "the advanced lock does not verify; left unchanged"
  node "$script_dir/lock-changes.cjs" "$root/$lockfile" "$scratch/advanced" "$repository" >&3 2>&1 ||
    die 1 "the advanced lock changes more than $repository; left unchanged"

  if cmp -s -- "$scratch/advanced" "$root/$lockfile"; then
    emit_output changed false
    return 0
  fi
  rm -rf -- "${scratch:?}/tree"
  {
    next="$(mktemp -- "$root/$lockfile.XXXXXX")" &&
      cp -- "$scratch/advanced" "$next" &&
      mv -fT -- "$next" "$root/$lockfile"
  } 2>&3 || die 1 "could not replace $lockfile; left unchanged"
  emit_output changed true
}

run_advance
