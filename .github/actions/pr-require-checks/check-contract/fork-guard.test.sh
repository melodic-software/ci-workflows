#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

unset PR_HEAD_REPO_ID PR_HEAD_REPO_FULL_NAME PR_BASE_REPO_ID PR_BASE_REPO_FULL_NAME GITHUB_EVENT_PATH ALLOW_FORKS OPTIONS_JSON

summary_file="$temporary_directory/step-summary"
base_repo_id=1001
fork_repo=external-contributor/ci-workflows
fork_repo_id=2002
queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"

base_repo=(PR_BASE_REPO_ID="$base_repo_id" PR_BASE_REPO_FULL_NAME="$repository")
same_head=(PR_HEAD_REPO_ID="$base_repo_id" PR_HEAD_REPO_FULL_NAME="$repository")
fork_head=(PR_HEAD_REPO_ID="$fork_repo_id" PR_HEAD_REPO_FULL_NAME="$fork_repo")
empty_head=(PR_HEAD_REPO_ID='' PR_HEAD_REPO_FULL_NAME='')

conforming_body=$'Closes #42\n\n## Summary\n\nAdds the fork guard.\n\n## Fix\n\nRejects cross-repo forks by default.\n\n## Verification\n\nUnit tests pass.\n\n## Related\n\nRefs: #1\n'

set_pull_fixture() {
  local title="$1" body="$2" labels="$3" queue_json="${4:-null}"
  jq -n \
    --arg title "$title" \
    --arg body "$body" \
    --arg labels "$labels" \
    --argjson queue "$queue_json" \
    '{
      data: {
        repository: ({
          pullRequest: {
            title: $title,
            body: $body,
            author: {__typename: "User", login: "someone"},
            labels: ($labels | if . == "" then [] else split(",") end | {totalCount: length, nodes: map({name: .})}),
            comments: {totalCount: 0, nodes: []}
          },
          pullRequestTemplates: []
        } + (if $queue == null then {} else {mergeQueue: $queue} end))
      }
    }' >"$fixtures/${pull_key}.json"
}

run_fork_case() {
  local expected_status="$1"
  shift
  : >"$summary_file"
  run_case "$expected_status" \
    GITHUB_STEP_SUMMARY="$summary_file" \
    EVENT_NAME=pull_request \
    ENFORCE_HOLD_LABEL=false \
    HOLD_LABEL=needs-human \
    PR_HEAD_REF='feat/same-repo' \
    "$@"
}

expect_graphql_call() {
  if ! grep -qF -- '-X POST graphql ' "$gh_log"; then
    fail_case 'expected GraphQL API call, got:' "$gh_log"
  fi
}

set_pull_fixture 'feat: same-repo change' "$conforming_body" ''

echo 'case: same-repo pull_request passes when allow-forks is default false'
run_fork_case 0 "${same_head[@]}" "${base_repo[@]}"
expect_output 'fork=pass'
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=pass'
expect_output 'hold=skipped'
expect_graphql_call
if ! grep -qxF -- "| Fork PR Guard | \`pass\` |" "$summary_file"; then
  fail_case 'missing Fork PR Guard pass row in step summary' "$summary_file"
fi

echo 'case: same-repo pull_request still enforces existing contract checks (title, do-not-merge, hold)'
set_pull_fixture 'wip: bad title' "$conforming_body" 'do-not-merge,needs-human'
run_fork_case 1 ENFORCE_HOLD_LABEL=true "${same_head[@]}" "${base_repo[@]}"
expect_output 'fork=pass'
expect_output 'title=fail'
expect_output 'do-not-merge=fail'
expect_output 'hold=fail'
expect_graphql_call

set_pull_fixture 'feat: fork change' "$conforming_body" ''

echo 'case: fork PR with different head.repo.id and head.repo.full_name fails closed when allow-forks=false'
run_fork_case 1 ALLOW_FORKS=false "${fork_head[@]}" "${base_repo[@]}"
expect_output 'fork=fail'
expect_output 'title=skipped'
expect_output 'do-not-merge=skipped'
expect_output 'linkage=skipped'
expect_output 'hold=skipped'
expect_log '::error::check-contract: cross-repo fork pull requests are disallowed by default'
expect_log "head='${fork_repo}' [id=${fork_repo_id}]"
expect_log "base='${repository}' [id=${base_repo_id}]"
expect_no_gh_calls_at_all
if ! grep -qxF -- "| Fork PR Guard | \`fail\` |" "$summary_file"; then
  fail_case 'missing Fork PR Guard fail row in step summary' "$summary_file"
fi

echo 'case: fork PR with different head.repo.id only fails closed'
run_fork_case 1 PR_HEAD_REPO_ID="$fork_repo_id" PR_HEAD_REPO_FULL_NAME="$repository" "${base_repo[@]}"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork pull requests are disallowed by default'
expect_no_gh_calls_at_all

echo 'case: fork PR with different head.repo.full_name only fails closed'
run_fork_case 1 PR_HEAD_REPO_ID="$base_repo_id" PR_HEAD_REPO_FULL_NAME="$fork_repo" "${base_repo[@]}"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork pull requests are disallowed by default'
expect_no_gh_calls_at_all

echo 'case: deleted or null head.repo (empty env values) fails closed when allow-forks=false'
run_fork_case 1 "${empty_head[@]}" "${base_repo[@]}"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork-PR guard failed closed: pull request head repository metadata is missing or deleted (head.repo is null)'
expect_no_gh_calls_at_all

echo 'case: literal null head.repo strings fail closed'
run_fork_case 1 PR_HEAD_REPO_ID='null' PR_HEAD_REPO_FULL_NAME='null' "${base_repo[@]}"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork-PR guard failed closed: invalid repository metadata'
expect_no_gh_calls_at_all

echo 'case: missing base.repo metadata fails closed'
run_fork_case 1 \
  "${same_head[@]}" \
  PR_BASE_REPO_ID='' \
  PR_BASE_REPO_FULL_NAME=''
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork-PR guard failed closed: pull request base repository metadata is missing'
expect_no_gh_calls_at_all

echo 'case: missing all repository metadata on pull_request event fails closed'
run_fork_case 1
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork-PR guard failed closed: pull request head repository metadata is missing or deleted (head.repo is null)'
expect_no_gh_calls_at_all

echo 'case: GITHUB_EVENT_PATH fallback passes on same-repo PR and fails closed on fork or null head.repo'
event_same="$temporary_directory/event-same.json"
jq -n --arg repo "$repository" --argjson id "$base_repo_id" \
  '{pull_request: {head: {repo: {id: $id, full_name: $repo}}, base: {repo: {id: $id, full_name: $repo}}}}' >"$event_same"
run_fork_case 0 GITHUB_EVENT_PATH="$event_same"
expect_output 'fork=pass'
expect_output 'title=pass'
expect_graphql_call

event_fork="$temporary_directory/event-fork.json"
jq -n --arg head "$fork_repo" --argjson head_id "$fork_repo_id" --arg base "$repository" --argjson base_id "$base_repo_id" \
  '{pull_request: {head: {repo: {id: $head_id, full_name: $head}}, base: {repo: {id: $base_id, full_name: $base}}}}' >"$event_fork"
run_fork_case 1 GITHUB_EVENT_PATH="$event_fork"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork pull requests are disallowed by default'
expect_no_gh_calls_at_all

event_null_head="$temporary_directory/event-null-head.json"
jq -n --arg base "$repository" --argjson base_id "$base_repo_id" \
  '{pull_request: {head: {repo: null}, base: {repo: {id: $base_id, full_name: $base}}}}' >"$event_null_head"
run_fork_case 1 GITHUB_EVENT_PATH="$event_null_head"
expect_output 'fork=fail'
expect_log 'head.repo is null'
expect_no_gh_calls_at_all

echo 'case: explicit empty PR_HEAD_REPO_* is never masked by GITHUB_EVENT_PATH'
run_fork_case 1 GITHUB_EVENT_PATH="$event_same" "${empty_head[@]}" "${base_repo[@]}"
expect_output 'fork=fail'
expect_log 'head.repo is null'
expect_no_gh_calls_at_all

echo 'case: attacker-controlled repository metadata is escaped in error annotations'
run_fork_case 1 \
  PR_HEAD_REPO_ID="$fork_repo_id" \
  PR_HEAD_REPO_FULL_NAME=$'evil/100%\n::warning::injected' \
  "${base_repo[@]}"
expect_output 'fork=fail'
expect_log 'evil/100%25%0A::warning::injected'
expect_no_gh_calls_at_all

echo 'case: pull_request_target event also enforces the fork guard'
run_fork_case 1 EVENT_NAME=pull_request_target "${fork_head[@]}" "${base_repo[@]}"
expect_output 'fork=fail'
expect_no_gh_calls_at_all

echo 'case: fork PR passes when allow-forks=true'
run_fork_case 0 ALLOW_FORKS=true "${fork_head[@]}" "${base_repo[@]}"
expect_output 'fork=skipped'
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=pass'
expect_graphql_call

echo 'case: fork PR passes when allow-forks is enabled via OPTIONS_JSON'
run_fork_case 0 OPTIONS_JSON='{"allow-forks":true}' "${fork_head[@]}" "${base_repo[@]}"
expect_output 'fork=skipped'
expect_output 'title=pass'
expect_graphql_call

echo 'case: deleted head.repo passes when allow-forks=true'
run_fork_case 0 ALLOW_FORKS=true "${empty_head[@]}" "${base_repo[@]}"
expect_output 'fork=skipped'
expect_output 'title=pass'
expect_graphql_call

echo 'case: invalid allow-forks value fails closed before any API call'
run_fork_case 1 ALLOW_FORKS=True "${same_head[@]}" "${base_repo[@]}"
expect_log "::error::check-contract: allow-forks must be 'true' or 'false', got: True"
expect_no_gh_calls_at_all

echo 'case: merge_group event passes cleanly with allow-forks=false and no PR repo env'
queue_json="$(jq -n --argjson number "$pr_number" '{entries: {totalCount: 1, nodes: [{position: 1, pullRequest: {number: $number, title: "feat: queued change", labels: {totalCount: 0, nodes: []}}}]}}')"
set_pull_fixture 'feat: queued change' "$conforming_body" '' "$queue_json"
run_fork_case 0 \
  PR_NUMBER='' \
  EVENT_NAME=merge_group \
  MERGE_GROUP_HEAD_REF="$queue_ref" \
  ALLOW_FORKS=false
expect_output 'fork=skipped'
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_output 'hold=skipped'
expect_graphql_call

report_contract_tests 'check-contract fork-guard'
