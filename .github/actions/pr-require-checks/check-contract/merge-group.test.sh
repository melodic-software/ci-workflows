#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"

set_merge_group_fixture() {
  local own_title="$1" own_labels="$2" queue_json="$3"
  jq -n \
    --arg title "$own_title" \
    --arg labels "$own_labels" \
    --argjson queue "$queue_json" \
    '{
      data: {
        repository: {
          pullRequest: {
            title: $title,
            body: "No related issue: test fixture",
            author: {__typename: "User", login: "someone"},
            labels: ($labels | if . == "" then [] else split(",") end | {totalCount: length, nodes: map({name: .})}),
            comments: {totalCount: 0, nodes: []}
          },
          pullRequestTemplates: [],
          mergeQueue: $queue
        }
      }
    }' >"$fixtures/${pull_key}.json"
}

entry_json() {
  local position="$1" number="$2" title="$3" labels="$4"
  jq -n \
    --argjson position "$position" \
    --argjson number "$number" \
    --arg title "$title" \
    --arg labels "$labels" \
    '{
      position: $position,
      pullRequest: {
        number: $number,
        title: $title,
        labels: ($labels | if . == "" then [] else split(",") end | {totalCount: length, nodes: map({name: .})})
      }
    }'
}

queue_from_entries() {
  printf '%s\n' "$@" | jq -s '{entries: {totalCount: length, nodes: .}}'
}

run_merge_group_case() {
  local expected_status="$1"
  shift
  run_case "$expected_status" \
    PR_NUMBER='' \
    EVENT_NAME=merge_group \
    MERGE_GROUP_HEAD_REF="$queue_ref" \
    ENFORCE_HOLD_LABEL=false \
    HOLD_LABEL=needs-human \
    "$@"
}

expect_single_graphql_call() {
  local total_calls graphql_calls
  total_calls="$(wc -l <"$gh_log")"
  graphql_calls="$(grep -c -- '-X POST graphql ' "$gh_log" || true)"
  if [[ "$total_calls" -ne 1 || "$graphql_calls" -ne 1 ]]; then
    fail_case "expected exactly 1 GraphQL API call and 0 extra calls, got:" "$gh_log"
  fi
}

echo 'case: merge_group pos 2 fails when pos 1 carries do-not-merge (enforce-hold-label=false)'
q="$(queue_from_entries \
  "$(entry_json 1 4 'feat: upstream change' 'do-not-merge')" \
  "$(entry_json 2 "$pr_number" 'feat: own clean change' '')")"
set_merge_group_fixture 'feat: own clean change' '' "$q"
run_merge_group_case 1
expect_output 'title=pass'
expect_output 'do-not-merge=fail'
expect_output 'linkage=skipped'
expect_output 'hold=skipped'
expect_log "queued pull request #4 (position 1) carries the 'do-not-merge' label"
expect_log "queued pull request #${pr_number} fails the contract"
expect_single_graphql_call

echo 'case: merge_group pos 2 fails when pos 1 carries do-not-merge (enforce-hold-label=true)'
run_merge_group_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'title=pass'
expect_output 'do-not-merge=fail'
expect_output 'hold=pass'
expect_output 'linkage=skipped'
expect_log "queued pull request #4 (position 1) carries the 'do-not-merge' label"
expect_single_graphql_call

echo 'case: merge_group pos 2 passes when pos 1 has the title GitHub writes for a revert'
q="$(queue_from_entries \
  "$(entry_json 1 4 'Revert "feat: upstream change"' '')" \
  "$(entry_json 2 "$pr_number" 'feat: own clean change' '')")"
set_merge_group_fixture 'feat: own clean change' '' "$q"
run_merge_group_case 0
expect_output 'title=pass'
expect_single_graphql_call

echo 'case: merge_group pos 2 fails when pos 1 has an invalid Conventional Commits title (enforce-hold-label=false)'
q="$(queue_from_entries \
  "$(entry_json 1 4 'wip: bad upstream title' '')" \
  "$(entry_json 2 "$pr_number" 'feat: own clean change' '')")"
set_merge_group_fixture 'feat: own clean change' '' "$q"
run_merge_group_case 1
expect_output 'title=fail'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_output 'hold=skipped'
expect_log 'queued pull request #4 (position 1) title does not follow Conventional Commits: "wip: bad upstream title"'
expect_log "queued pull request #${pr_number} fails the contract"
expect_single_graphql_call

echo 'case: merge_group pos 2 fails when pos 1 lacks required scope under require-scope=true'
q="$(queue_from_entries \
  "$(entry_json 1 4 'feat: missing scope upstream' '')" \
  "$(entry_json 2 "$pr_number" 'feat(ci): own scoped change' '')")"
set_merge_group_fixture 'feat(ci): own scoped change' '' "$q"
run_merge_group_case 1 REQUIRE_SCOPE=true
expect_output 'title=fail'
expect_output 'do-not-merge=pass'
expect_log 'queued pull request #4 (position 1) title does not follow Conventional Commits: "feat: missing scope upstream"'
expect_log 'a scope is REQUIRED'
expect_single_graphql_call

echo 'case: merge_group pos 2 fails when pos 1 carries a custom do-not-merge label with spaces'
q="$(queue_from_entries \
  "$(entry_json 1 4 'feat: upstream change' 'do not merge')" \
  "$(entry_json 2 "$pr_number" 'feat: own clean change' '')")"
set_merge_group_fixture 'feat: own clean change' '' "$q"
run_merge_group_case 1 'DO_NOT_MERGE_LABEL=do not merge'
expect_output 'title=pass'
expect_output 'do-not-merge=fail'
expect_log "queued pull request #4 (position 1) carries the 'do not merge' label"
expect_single_graphql_call

echo 'case: merge_group pos 2 reports all upstream failures and escapes attacker-controlled titles'
evil_title=$'wip: 100% bad\n::set-output name=x::y'
q="$(queue_from_entries \
  "$(entry_json 1 4 "$evil_title" 'do-not-merge,needs-human')" \
  "$(entry_json 2 "$pr_number" 'feat: own clean change' '')")"
set_merge_group_fixture 'feat: own clean change' '' "$q"
run_merge_group_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'title=fail'
expect_output 'do-not-merge=fail'
expect_output 'hold=fail'
expect_output 'linkage=skipped'
expect_log 'queued pull request #4 (position 1) title does not follow Conventional Commits: "wip: 100%25 bad%0A::set-output name=x::y"'
expect_log "queued pull request #4 (position 1) carries the 'do-not-merge' label"
expect_log "queued pull request #4 carries the 'needs-human' hold label"
expect_single_graphql_call

echo 'case: merge_group pos 2 passes when pos 1 and pos 2 are clean and pos 3 behind own is held with bad title'
q="$(queue_from_entries \
  "$(entry_json 1 4 'feat: clean first' 'documentation')" \
  "$(entry_json 2 "$pr_number" 'fix(mq): clean own' '')" \
  "$(entry_json 3 9 'not conventional at all' 'do-not-merge,needs-human')")"
set_merge_group_fixture 'fix(mq): clean own' '' "$q"
run_merge_group_case 0 ENFORCE_HOLD_LABEL=false
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_output 'hold=skipped'
expect_no_log '#9'
expect_single_graphql_call

run_merge_group_case 0 ENFORCE_HOLD_LABEL=true
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_output 'hold=pass'
expect_no_log '#9'
expect_single_graphql_call

echo 'case: merge_group with enforce-hold-label=false ignores upstream needs-human while still checking title and do-not-merge'
q="$(queue_from_entries \
  "$(entry_json 1 4 'feat: clean title with hold only' 'needs-human')" \
  "$(entry_json 2 "$pr_number" 'feat: own clean change' '')")"
set_merge_group_fixture 'feat: own clean change' '' "$q"
run_merge_group_case 0 ENFORCE_HOLD_LABEL=false
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_output 'hold=skipped'
expect_single_graphql_call

echo 'case: merge_group pos 3 reports multiple distinct upstream blockers in position order'
q="$(queue_from_entries \
  "$(entry_json 1 3 'bad title at pos 1' '')" \
  "$(entry_json 2 5 'feat: held at pos 2' 'do-not-merge')" \
  "$(entry_json 3 "$pr_number" 'feat: own clean change' '')")"
set_merge_group_fixture 'feat: own clean change' '' "$q"
run_merge_group_case 1
expect_output 'title=fail'
expect_output 'do-not-merge=fail'
expect_log 'queued pull request #3 (position 1) title does not follow Conventional Commits: "bad title at pos 1"'
expect_log "queued pull request #5 (position 2) carries the 'do-not-merge' label"
expect_single_graphql_call

echo 'case: merge_group fails closed when mergeQueue is unreadable or incomplete even with enforce-hold-label=false'
for queue_shape in absent-entry null-queue short-entries short-labels missing-title; do
  q="$(queue_from_entries \
    "$(entry_json 1 4 'feat: first' '')" \
    "$(entry_json 2 "$pr_number" 'feat: own clean change' '')")"
  set_merge_group_fixture 'feat: own clean change' '' "$q"
  case "$queue_shape" in
    absent-entry)
      q="$(queue_from_entries \
        "$(entry_json 1 4 'feat: first' '')" \
        "$(entry_json 2 5 'feat: second' '')")"
      set_merge_group_fixture 'feat: own clean change' '' "$q"
      ;;
    null-queue)
      set_merge_group_fixture 'feat: own clean change' '' 'null'
      ;;
    short-entries)
      truncate_read '.data.repository.mergeQueue.entries.totalCount'
      ;;
    short-labels)
      truncate_read '.data.repository.mergeQueue.entries.nodes[0].pullRequest.labels.totalCount'
      ;;
    missing-title)
      jq 'del(.data.repository.mergeQueue.entries.nodes[0].pullRequest.title)' "$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
      mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
      ;;
    *) ;;
  esac
  run_merge_group_case 1 ENFORCE_HOLD_LABEL=false
  expect_output 'title=fail'
  expect_output 'do-not-merge=fail'
  expect_output 'linkage=skipped'
  expect_output 'hold=skipped'
  expect_log 'merge-queue-unreadable'
  expect_output 'unreadable=true'
done

echo 'case: a blocking label that was read is not reported as unreadable when the queue is'
for blocking_label in needs-human do-not-merge; do
  set_merge_group_fixture 'feat: own clean change' "$blocking_label" 'null'
  run_merge_group_case 1 ENFORCE_HOLD_LABEL=true
  expect_log 'merge-queue-unreadable'
  expect_no_output 'unreadable=true'
done

echo 'case: a hold label that is not enforced does not stop the unreadable report'
set_merge_group_fixture 'feat: own clean change' 'needs-human' 'null'
run_merge_group_case 1 ENFORCE_HOLD_LABEL=false
expect_output 'unreadable=true'

report_contract_tests 'check-contract merge-group'
