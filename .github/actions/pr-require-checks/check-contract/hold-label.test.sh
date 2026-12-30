#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

hold_fix="Fix: do what the review's comment on the pull request says; a person removes a label that a person added."

label_pull() {
  set_pull 'feat: add check-contract' "$conforming_body" someone "$1"
}

echo 'case: the hold label is not checked unless enforce-hold-label is on'
label_pull 'needs-human'
run_case 0
expect_output 'hold=skipped'
expect_no_log 'hold label'

echo 'case: enforce-hold-label fails a pull request that carries needs-human'
label_pull 'documentation,needs-human'
run_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_output 'do-not-merge=pass'
expect_log "::error::check-contract: this PR carries the 'needs-human' hold label. ${hold_fix}"

echo 'case: enforce-hold-label passes a pull request without the hold label'
label_pull 'documentation,needs-human-review'
run_case 0 ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
expect_no_log 'hold label'

echo 'case: hold-label names the label that holds'
label_pull 'needs-human'
run_case 0 ENFORCE_HOLD_LABEL=true 'HOLD_LABEL=owner hold'
expect_output 'hold=pass'
label_pull 'owner hold'
run_case 1 ENFORCE_HOLD_LABEL=true 'HOLD_LABEL=owner hold'
expect_output 'hold=fail'
expect_log "carries the 'owner hold' hold label"

rules_key="GET_repos_melodic-software_ci-workflows_rules_branches_main"
set_required_check() {
  jq -n --arg context "$1" --argjson app "$2" \
    '[{type: "merge_queue"}, {type: "required_status_checks", parameters: {required_status_checks: [{context: $context, integration_id: $app}]}}]' \
    >"$fixtures/${rules_key}.json"
}
review_status_policy="$script_directory/../../resolve-review-status/policy.json"
review_context="$(jq -r .context "$review_status_policy")"
writer_app="$(jq .writerAppId "$review_status_policy")"

echo 'case: the hold label does not fail the check where a ruleset requires the review status of the App'
label_pull 'needs-human'
set_required_check "$review_context" "$writer_app"
run_case 0 ENFORCE_HOLD_LABEL=true BASE_REF=main
expect_output 'hold=skipped'
expect_log "::notice::check-contract: this PR carries the 'needs-human' hold label and waits for a person"
expect_no_log '::error::'

echo 'case: do-not-merge still fails the check there'
label_pull 'needs-human,do-not-merge'
run_case 1 ENFORCE_HOLD_LABEL=true BASE_REF=main
expect_output 'do-not-merge=fail'

echo 'case: another hold label still fails the check there'
label_pull 'owner hold'
run_case 1 ENFORCE_HOLD_LABEL=true BASE_REF=main 'HOLD_LABEL=owner hold'
expect_output 'hold=fail'

echo 'case: the hold label fails the check when the ruleset requires another status or another writer'
label_pull 'needs-human'
set_required_check 'CI Status' "$writer_app"
run_case 1 ENFORCE_HOLD_LABEL=true BASE_REF=main
expect_output 'hold=fail'
set_required_check "$review_context" 15368
run_case 1 ENFORCE_HOLD_LABEL=true BASE_REF=main
expect_output 'hold=fail'
set_required_check "$review_context" null
run_case 1 ENFORCE_HOLD_LABEL=true BASE_REF=main
expect_output 'hold=fail'

echo 'case: the hold label fails the check without a merge queue, which reads the label again'
set_required_check "$review_context" "$writer_app"
jq 'map(select(.type != "merge_queue"))' <"$fixtures/${rules_key}.json" >"$fixtures/rules.tmp"
mv -- "$fixtures/rules.tmp" "$fixtures/${rules_key}.json"
run_case 1 ENFORCE_HOLD_LABEL=true BASE_REF=main
expect_output 'hold=fail'

echo 'case: a refused read of the rules names the answer of GitHub'
printf 'gh: Resource not accessible by integration (HTTP 403)\n' >"$fixtures/${rules_key}.err"
run_case 1 ENFORCE_HOLD_LABEL=true BASE_REF=main
expect_output 'hold=fail'
expect_no_log 'command not found'
rm -f -- "$fixtures/${rules_key}.err"

echo 'case: the hold label fails the check when the rules cannot be read'
set_required_check "$review_context" "$writer_app"
printf '99\n' >"$fixtures/${rules_key}.fail-times"
run_case 1 ENFORCE_HOLD_LABEL=true BASE_REF=main
expect_output 'hold=fail'
rm -f -- "$fixtures/${rules_key}.fail-times" "$fixtures/${rules_key}.json"

echo 'case: the rules are not read for a pull request without the hold label'
label_pull 'documentation'
run_case 0 ENFORCE_HOLD_LABEL=true BASE_REF=main
if grep -qF 'rules/branches' "$gh_log"; then
  fail_case 'the rules were read although no hold label is set' "$gh_log"
fi

echo 'case: an enforce-hold-label other than true or false fails before any read'
run_case 1 ENFORCE_HOLD_LABEL=True
expect_log "::error::check-contract: enforce-hold-label must be 'true' or 'false', got: True"
expect_no_gh_calls_at_all

echo 'case: a label read that fails after its resends fails the hold by name'
label_pull ''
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
label_pull 'documentation'
truncate_read '.data.repository.pullRequest.labels.totalCount'
run_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log 'hold-label-unreadable'

echo 'case: a merge group with the hold off still reads the merge queue while skipping hold'
label_pull ''
set_queue "1:5:needs-human" "2:${pr_number}:"
run_queue_case 0
expect_output 'hold=skipped'
expect_gh_call 'mergeQueue'

echo 'case: a merge group fails when a pull request ahead in it carries the hold label'
set_queue "1:4:" "2:5:needs-human" "3:${pr_number}:" "4:9:needs-human"
run_queue_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log "::error::check-contract: queued pull request #5 carries the 'needs-human' hold label and is in this merge group. ${hold_fix}"
expect_no_log 'queued pull request #4 carries'
expect_no_log 'queued pull request #9 carries'
expect_log "queued pull request #${pr_number} fails the contract"
expect_gh_call "mergeQueue(branch: \$branch)"
expect_gh_call '-f branch=main'

echo 'case: a merge group passes when only a pull request behind it carries the hold label'
set_queue "1:4:" "2:${pr_number}:documentation" "3:9:needs-human"
run_queue_case 0 ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
expect_log "check-contract: no pull request in this merge group carries the 'needs-human' hold label."

echo 'case: a merge group fails when the queued pull request itself carries the hold label'
set_queue "1:4:" "2:${pr_number}:needs-human"
run_queue_case 1 ENFORCE_HOLD_LABEL=true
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
  run_queue_case 1 ENFORCE_HOLD_LABEL=true
  expect_output 'hold=fail'
  expect_log "::error::check-contract: hold-label-unreadable: cannot tell whether the merge queue of 'main' (pull request #${pr_number} absent from it, or its entries or their labels incomplete) carries the 'needs-human' hold label"
done
echo 'case: a merge group on a branch with a slash reads that branch queue'
set_queue "1:${pr_number}:"
queue_base=release/v1 run_queue_case 0 ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
expect_gh_call '-f branch=release/v1'

report_contract_tests 'check-contract hold-label'
