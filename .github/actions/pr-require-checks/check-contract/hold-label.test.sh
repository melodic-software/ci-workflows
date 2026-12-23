#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

echo 'case: the hold label is not checked unless enforce-hold-label is on'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone 'needs-human'
run_case 0
expect_output 'hold=skipped'
expect_no_log 'hold label'

echo 'case: enforce-hold-label fails a pull request that carries needs-human'
set_pull 'feat: add check-contract' "$conforming_body" someone 'documentation,needs-human'
run_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_output 'do-not-merge=pass'
expect_log "::error::check-contract: this PR carries the 'needs-human' hold label; a person removes it to release the hold."

echo 'case: enforce-hold-label passes a pull request without the hold label'
set_pull 'feat: add check-contract' "$conforming_body" someone 'documentation,needs-human-review'
run_case 0 ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
expect_no_log 'hold label'

echo 'case: hold-label names the label that holds'
set_pull 'feat: add check-contract' "$conforming_body" someone 'needs-human'
run_case 0 ENFORCE_HOLD_LABEL=true 'HOLD_LABEL=owner hold'
expect_output 'hold=pass'
set_pull 'feat: add check-contract' "$conforming_body" someone 'owner hold'
run_case 1 ENFORCE_HOLD_LABEL=true 'HOLD_LABEL=owner hold'
expect_output 'hold=fail'
expect_log "carries the 'owner hold' hold label"

echo 'case: an enforce-hold-label other than true or false fails before any read'
run_case 1 ENFORCE_HOLD_LABEL=True
expect_log "::error::check-contract: enforce-hold-label must be 'true' or 'false', got: True"
expect_no_gh_calls_at_all

echo 'case: a label read that fails after its resends fails the hold by name'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '99\n' >"$fixtures/${pull_key}.fail-times"
run_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log "::error::check-contract: hold-label-unreadable: cannot tell whether pull request ${repository}#${pr_number} carries the 'needs-human' hold label, so this run fails; re-run this job once GitHub answers."
if [[ "$(cat "$calls/${pull_key}.count")" != 3 ]]; then
  fail_case "expected the label read to be sent 3 times, got $(cat "$calls/${pull_key}.count")"
fi
printf '99\n' >"$fixtures/${pull_key}.fail-times"
run_case 1
expect_output 'hold=skipped'
expect_no_log 'hold-label-unreadable'
printf '0\n' >"$fixtures/${pull_key}.fail-times"

echo 'case: an incomplete label page fails the hold by name'
set_pull 'feat: add check-contract' "$conforming_body" someone 'documentation'
truncate_read '.data.repository.pullRequest.labels.totalCount'
run_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log 'hold-label-unreadable'

hold_queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"

echo 'case: a merge group with the hold off still reads the merge queue while skipping hold'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
set_queue "1:5:needs-human" "2:${pr_number}:"
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref"
expect_output 'hold=skipped'
expect_gh_call 'mergeQueue'

echo 'case: a merge group fails when a pull request ahead in it carries the hold label'
set_queue "1:4:" "2:5:needs-human" "3:${pr_number}:" "4:9:needs-human"
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref" ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log "::error::check-contract: queued pull request #5 carries the 'needs-human' hold label and is in this merge group; a person removes it to release the hold."
expect_no_log 'queued pull request #4 carries'
expect_no_log 'queued pull request #9 carries'
expect_log "queued pull request #${pr_number} fails the contract"
# shellcheck disable=SC2016 # `$branch` is the GraphQL variable the query names.
expect_gh_call 'mergeQueue(branch: $branch)'
expect_gh_call '-f branch=main'

echo 'case: a merge group passes when only a pull request behind it carries the hold label'
set_queue "1:4:" "2:${pr_number}:documentation" "3:9:needs-human"
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref" ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
expect_log "check-contract: no pull request in this merge group carries the 'needs-human' hold label."

echo 'case: a merge group fails when the queued pull request itself carries the hold label'
set_queue "1:4:" "2:${pr_number}:needs-human"
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref" ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log "queued pull request #${pr_number} carries the 'needs-human' hold label"

echo 'case: a merge group whose queue cannot be read whole fails the hold by name'
for queue_shape in absent-entry null-queue short-labels short-entries; do
  case "$queue_shape" in
    absent-entry) set_queue "1:4:" "2:5:" ;;
    null-queue) set_queue null ;;
    short-labels)
      set_queue "1:4:" "2:${pr_number}:"
      truncate_read '.data.repository.mergeQueue.entries.nodes[0].pullRequest.labels.totalCount'
      ;;
    *)
      set_queue "1:4:" "2:${pr_number}:"
      truncate_read '.data.repository.mergeQueue.entries.totalCount'
      ;;
  esac
  run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref" ENFORCE_HOLD_LABEL=true
  expect_output 'hold=fail'
  expect_log "::error::check-contract: hold-label-unreadable: cannot tell whether the merge queue of 'main' (pull request #${pr_number} absent from it, or its entries or their labels incomplete) carries the 'needs-human' hold label"
done
echo 'case: a merge group on a branch with a slash reads that branch queue'
set_queue "1:${pr_number}:"
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="refs/heads/gh-readonly-queue/release/v1/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567" ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
expect_gh_call '-f branch=release/v1'
clear_queue

report_contract_tests 'check-contract hold-label'
