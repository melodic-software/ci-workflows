#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG_COUNT GIT_TOKEN
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

if [[ -z ${REAL_STANDARDS_ROOT:-} ]]; then
  echo "REAL_STANDARDS_ROOT unset: skipped the comment policy source cases."
  exit 0
fi

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

conventions=docs/conventions
org_copy="$conventions/comment-policy.org.yaml"
opt_in="$conventions/source-control.yaml"
key='standards_repository: melodic-software/standards'
shipped="$(sed -n 's/^comment_lint: *//p' "$REAL_STANDARDS_ROOT/components/comment-policy/comment-policy.org.yaml")"
case "$shipped" in
  block) copied=report ;;
  report) copied=block ;;
  *)
    echo "FAIL: the policy in standards sets comment_lint to '$shipped', not report or block"
    exit 1
    ;;
esac
failures=0

commit() {
  git -C "$repository" add -A
  git -C "$repository" -c user.name=t -c user.email=t@example.invalid commit -q -m "$1"
}

base_with() {
  repository="$(mktemp -d "$tmp/repository.XXXXXX")"
  git -c init.defaultBranch=main init -q "$repository"
  mkdir -p "$repository/$conventions"
  printf 'x = 1\n' >"$repository/app.py"
  [[ -z $1 ]] || printf '%s\n' "$1" >"$repository/$opt_in"
  [[ -z $2 ]] || printf 'comment_lint: %s\ncomment_posture: necessary\n' "$2" >"$repository/$org_copy"
  commit base
  git -C "$repository" update-ref refs/remotes/origin/main HEAD
  printf 'x = 2\n' >"$repository/app.py"
}

expect_level() {
  commit change
  local status=0 level
  mkdir -p "$repository/.git/runner"
  : >"$repository/.git/output"
  (
    cd "$repository"
    HEAD_SHA="$(git rev-parse HEAD)" BASE_REF=main STANDARDS_DIR="$REAL_STANDARDS_ROOT" \
    RUNNER_TEMP="$repository/.git/runner" GITHUB_OUTPUT="$repository/.git/output" GITHUB_STEP_SUMMARY='' \
      bash "$action_directory/run.sh" prepare
  ) >"$repository/.git/log" 2>&1 || status=$?
  level="$(sed -n 's/^level=//p' "$repository/.git/output")"
  if [[ "$status ${level:-off}" == "0 $2" ]]; then
    echo "ok: $1"
  else
    echo "FAIL: $1: exit $status, level ${level:-off}, want exit 0, level $2 ($(<"$repository/.git/log"))"
    failures=$((failures + 1))
  fi
}

base_with "$key" ''
expect_level "a caller that names standards and has no copy gets the organization policy" "$shipped"

base_with '' ''
expect_level "a caller that names no standards repository keeps the lint off" off

base_with 'standards_repository: someone-else/standards' ''
expect_level "a caller that names another standards repository keeps the lint off" off

base_with '' block
expect_level "a caller with a copy and no key is judged by its copy" block

base_with "$key" "$copied"
expect_level "a committed copy wins over the policy in standards" "$copied"

base_with "$key" ''
rm -- "$repository/$opt_in"
expect_level "a change that removes the key is judged by the key at its base" "$shipped"

base_with "$key" ''
printf 'comment_lint: off\ncomment_posture: necessary\n' >"$repository/$org_copy"
expect_level "a change that adds a weaker copy is judged by the policy at its base" "$shipped"

base_with "$key" block
rm -- "$repository/$org_copy"
expect_level "a change that deletes the copy is judged by the policy at its base" block

((failures == 0)) || {
  echo "$failures comment policy source case(s) failed"
  exit 1
}
echo "All comment policy source cases passed."
