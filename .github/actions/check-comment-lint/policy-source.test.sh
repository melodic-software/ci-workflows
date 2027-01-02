#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG_COUNT GIT_TOKEN
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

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
  block | report) ;;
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
  [[ -z ${3:-} ]] || printf '%s\n' "$3" >"$repository/automation.json"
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

base_with '' '' '{"schemaVersion":1,"conventions":{"standardsRepository":"melodic-software/standards"}}'
expect_level "a caller naming standards in automation.json without source-control.yaml gets the organization policy" "$shipped"

base_with 'standards_repository: none' '' '{"schemaVersion":1,"conventions":{"standardsRepository":"melodic-software/standards"}}'
expect_level "automation.json conventions.standardsRepository wins over source-control.yaml opt-out" "$shipped"

base_with "$key" '' '{"schemaVersion":1,"conventions":{"standardsRepository":"someone-else/standards"}}'
expect_level "automation.json naming another standards repository overrides source-control.yaml and keeps the lint off" off

base_with '' '' '{"schemaVersion":1,"conventions":{"standardsRepository":"none"}}'
expect_level "automation.json naming none keeps the lint off" off

base_with "$key" '' '{"schemaVersion":1}'
expect_level "automation.json omitting conventions falls back to source-control.yaml" "$shipped"

base_with '' '' '{"schemaVersion":1,"conventions":{"standardsRepository":"melodic-software/standards"}}'
rm -- "$repository/automation.json"
expect_level "a change that removes automation.json is judged by automation.json at its base" "$shipped"

base_with '' ''
expect_level "a caller that names no standards repository keeps the lint off" off

base_with 'standards_repository: someone-else/standards' ''
expect_level "a caller that names another standards repository keeps the lint off" off

base_with '' block
expect_level "a caller with a copy and no key is judged by its copy" block

base_with "$key" "$shipped"
expect_level "a caller that still has its synced copy gets the organization policy" "$shipped"

base_with "$key" ''
rm -- "$repository/$opt_in"
expect_level "a change that removes the key is judged by the key at its base" "$shipped"

base_with "$key" ''
printf 'comment_lint: off\ncomment_posture: necessary\n' >"$repository/$org_copy"
expect_level "a change that adds a weaker copy is judged by the policy at its base" "$shipped"

base_with "$key" "$shipped"
rm -- "$repository/$org_copy"
expect_level "a change that deletes the synced copy keeps the organization policy" "$shipped"

lint_repository() {
  local base_ref="$1" standards="$2" head_sha=''
  commit change
  mkdir -p "$tmp/runner"
  : >"$repository/.git/output"
  [[ -z $base_ref ]] || head_sha="$(git -C "$repository" rev-parse HEAD)"
  status=0
  (
    cd "$repository"
    HEAD_SHA="$head_sha" BASE_REF="$base_ref" COMMENT_LINT_SCOPE=repo STANDARDS_DIR="$standards" \
      RUNNER_TEMP="$tmp/runner" GITHUB_OUTPUT="$repository/.git/output" GITHUB_STEP_SUMMARY='' \
      bash "$action_directory/run.sh" lint
  ) >"$repository/.git/log" 2>&1 || status=$?
}
expect_repo_lint() {
  local status
  printf '# narrates the assignment\nx = 2\n' >"$repository/app.py"
  lint_repository "$2" "$REAL_STANDARDS_ROOT"
  if [[ $status -eq $3 ]] && { [[ $3 -eq 0 ]] || grep -q '^app\.py:1: ' "$repository/.git/log"; }; then
    echo "ok: $1"
  else
    echo "FAIL: $1: exit $status, want $3 ($(<"$repository/.git/log"))"
    failures=$((failures + 1))
  fi
}
excluding='{"schemaVersion":1,"conventions":{"commentPolicy":{"exclude":["app.py"]}}}'

base_with '' block '{"schemaVersion":1}'
printf '%s\n' "$excluding" >"$repository/automation.json"
expect_repo_lint "a whole-repository scan ignores the exclude entry that the change adds" main 1

base_with '' block '{"schemaVersion":1}'
printf '%s\n' "$excluding" >"$repository/automation.json"
expect_repo_lint "a whole-repository scan without a change takes the exclude entry at HEAD" '' 0

base_with '' block '{ "commentPolicy"'
printf '{"schemaVersion":1,"conventions":{"commentPolicy":{}}}\n' >"$repository/automation.json"
expect_repo_lint "a whole-repository scan judges a change that repairs the settings of its base" main 1

expect_large_repo_lint() {
  local status judged
  seq -f 'x = %.0f' 5001 >"$repository/bulk.py"
  lint_repository '' "$2"
  judged="$(sed -n 's/^judged=//p' "$repository/.git/output")"
  if [[ "$status ${judged:-false}" == "$3" ]] && grep -qE -- "$4" <<<"$(<"$repository/.git/log")"; then
    echo "ok: $1"
  else
    echo "FAIL: $1: exit and judged '$status ${judged:-false}', want '$3' and a line that matches '$4' ($(<"$repository/.git/log"))"
    failures=$((failures + 1))
  fi
}

base_with '' block
printf '# narrates the assignment\nx = 2\n' >"$repository/app.py"
expect_large_repo_lint "a whole-repository scan above the line limit reports a refused comment" "$REAL_STANDARDS_ROOT" '1 true' '^app\.py:1: '

base_with '' block
expect_large_repo_lint "a whole-repository scan above the line limit passes without a refused comment" "$REAL_STANDARDS_ROOT" '0 true' '^$'

deferring="$tmp/deferring-standards"
mkdir "$deferring"
cp -R "$REAL_STANDARDS_ROOT/components" "$deferring/components"
deferring_engine="$deferring/components/lefthook/comment-lint"
mv "$deferring_engine/comment-lint.sh" "$deferring_engine/limited-comment-lint.sh"
cat >"$deferring_engine/comment-lint.sh" <<'EOF'
#!/bin/sh
STANDARDS_COMMENT_LINT_MAX_LINES=5 exec sh "${0%/*}/limited-comment-lint.sh"
EOF
base_with '' block
expect_large_repo_lint "a whole-repository scan that the engine defers anyway fails" "$deferring" '1 false' 'did not judge the repository: .*STANDARDS_COMMENT_LINT_MAX_LINES=5'

((failures == 0)) || {
  echo "$failures comment policy source case(s) failed"
  exit 1
}
echo "All comment policy source cases passed."
