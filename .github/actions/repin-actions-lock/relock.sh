#!/usr/bin/env bash
set -euo pipefail

command_name="${RELOCK_COMMAND:-${1:-}}"
branch="${RELOCK_BRANCH:-chore/refresh-actions-lock}"
base="${RELOCK_BASE:-main}"
dry_run="${RELOCK_DRY_RUN:-false}"
title="${RELOCK_TITLE:-chore(ci): refresh actions.lock pins}"
gh_bin="${RELOCK_GH_BIN:-gh}"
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

run_relock() {
  [[ -f "$lockfile" ]] || die 2 "lockfile not found: $lockfile"
  install_actions_lock
  "$lock_bin" --relock --no-narrow --no-interactive --no-onboard ||
    die 1 "gh-actions-lock --relock failed"

  if git diff --quiet -- "$lockfile"; then
    emit_output changed false
    emit_output patch-file ""
    return 0
  fi

  emit_output changed true
  if [[ "$dry_run" == "true" ]]; then
    git checkout -- "$lockfile"
    emit_output patch-file ""
    return 0
  fi

  local patch_file="$patch_dir/actions-lock-relock.patch"
  git diff -- "$lockfile" >"$patch_file"
  git checkout -- "$lockfile"
  emit_output patch-file "$patch_file"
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

run_publish_pr() {
  [[ -n "${GITHUB_REPOSITORY:-}" ]] || die 2 "GITHUB_REPOSITORY is required"
  local existing_url
  existing_url="$("$gh_bin" pr list \
    --repo "$GITHUB_REPOSITORY" \
    --head "$branch" \
    --base "$base" \
    --state open \
    --json url \
    --jq '.[0].url // ""')"

  local pr_url="$existing_url"
  if [[ -z "$pr_url" ]]; then
    local body
    body="$(
      cat <<'EOF'
No related issue: scheduled refresh of `.github/workflows/actions.lock` pins via `maintenance-relock-actions.yml`.

## Summary

Refreshes moved action references in `.github/workflows/actions.lock` using `gh actions-lock --relock --no-narrow --no-interactive --no-onboard`.

## Fix

- **`.github/workflows/actions.lock`**: updates locked commit SHAs for moved upstream references without onboarding untracked workflows.

## Verification

- Generated by `gh actions-lock --relock --no-narrow --no-interactive --no-onboard`; verified by this pull request's required `CI Status` checks.

## Related

- Automated refresh via `melodic-software/ci-workflows/.github/workflows/maintenance-relock-actions.yml`.
EOF
    )"
    pr_url="$("$gh_bin" pr create \
      --repo "$GITHUB_REPOSITORY" \
      --head "$branch" \
      --base "$base" \
      --title "$title" \
      --body "$body")" || die 1 "failed to open refresh pull request"
  fi

  "$gh_bin" pr merge "$pr_url" --squash --auto >/dev/null ||
    printf 'relock.sh: auto-merge not armed on %s\n' "$pr_url" >&2
}

case "$command_name" in
  relock) run_relock ;;
  advance) run_advance ;;
  publish-pr) run_publish_pr ;;
  *) die 2 "unknown command: '${command_name}' (expected relock, advance or publish-pr)" ;;
esac
