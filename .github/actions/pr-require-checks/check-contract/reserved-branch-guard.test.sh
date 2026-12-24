#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

unset ALLOW_FORKS BASE_REF ENFORCE_HOLD_LABEL GITHUB_EVENT_PATH HOLD_LABEL OPTIONS_JSON PR_HEAD_REF RATE_LIMIT_WAIT_SECONDS TITLE_MODE

summary_file="$temporary_directory/step-summary"
base_repo_id=1001
queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"

run_guard_case() {
  local expected_status="$1"
  shift
  : >"$summary_file"
  run_case "$expected_status" \
    GITHUB_STEP_SUMMARY="$summary_file" \
    EVENT_NAME=pull_request \
    PR_HEAD_REPO_ID="$base_repo_id" \
    PR_HEAD_REPO_FULL_NAME="$repository" \
    PR_BASE_REPO_ID="$base_repo_id" \
    PR_BASE_REPO_FULL_NAME="$repository" \
    TYPES=feat \
    "$@"
}

set_pull 'feat: valid change' "$conforming_body" octocat ''

echo 'case: normal branch passes reserved-branch guard'
run_guard_case 0 PR_HEAD_REF='feat/legit-change'
expect_output 'reserved-branch=pass'
grep -qxF -- "| Reserved Branch Guard | \`pass\` |" "$summary_file" || fail_case 'missing summary row' "$summary_file"

echo 'case: gh-readonly-queue/main/pr-* head branch is rejected before any API call'
run_guard_case 1 PR_HEAD_REF='gh-readonly-queue/main/pr-42-deadbeef'
expect_output 'reserved-branch=fail'
expect_log "reserved merge-queue branch namespace 'gh-readonly-queue/'"
expect_no_gh_calls_at_all

echo 'case: uppercase GH-READONLY-QUEUE/ and refs/heads/ prefix are rejected'
run_guard_case 1 PR_HEAD_REF='GH-READONLY-QUEUE/main/pr-1'
expect_output 'reserved-branch=fail'
expect_no_gh_calls_at_all

run_guard_case 1 PR_HEAD_REF='refs/heads/gh-readonly-queue/main/pr-1'
expect_output 'reserved-branch=fail'
expect_no_gh_calls_at_all

echo 'case: allow-forks=true does NOT bypass reserved-branch guard'
run_guard_case 1 ALLOW_FORKS=true PR_HEAD_REF='gh-readonly-queue/main/pr-99'
expect_output 'fork=skipped'
expect_output 'reserved-branch=fail'
expect_no_gh_calls_at_all

echo 'case: missing PR_HEAD_REF fails closed on pull_request'
run_guard_case 1 PR_HEAD_REF=''
expect_output 'reserved-branch=fail'
expect_log 'pull request head branch ref is missing'
expect_no_gh_calls_at_all

echo 'case: GITHUB_EVENT_PATH fallback rejects gh-readonly-queue/ head.ref'
event_file="$temporary_directory/event.json"
jq -n --arg head "$repository" --argjson id "$base_repo_id" \
  '{pull_request: {head: {ref: "gh-readonly-queue/main/pr-evil", repo: {id: $id, full_name: $head}}, base: {repo: {id: $id, full_name: $head}}}}' >"$event_file"
run_guard_case 1 GITHUB_EVENT_PATH="$event_file"
expect_output 'reserved-branch=fail'
expect_no_gh_calls_at_all

echo 'case: merge_group event on gh-readonly-queue/main/pr-* passes cleanly'
set_queue "1:${pr_number}"
run_guard_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_output 'reserved-branch=skipped'
expect_output 'title=pass'

report_contract_tests 'check-contract reserved-branch-guard'
