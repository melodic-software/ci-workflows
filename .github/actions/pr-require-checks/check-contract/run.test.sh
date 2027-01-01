#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

echo 'case: an event with no pull request skips every check'
set_pull 'feat: something' "$conforming_body" someone ''
run_case 0 PR_NUMBER=''
expect_log '::notice::check-contract: no pull request in this event; nothing to check'
expect_output 'title=skipped'
expect_output 'do-not-merge=skipped'
expect_output 'linkage=skipped'
expect_no_gh_calls_at_all

queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"

echo 'case: a merge group fails when the queued pull request carries do-not-merge'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do-not-merge'
set_queue "1:${pr_number}:do-not-merge:feat: add check-contract"
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_output 'do-not-merge=fail'
expect_output 'title=pass'
expect_output 'linkage=skipped'
expect_log "queued pull request #${pr_number} (position 1) carries the 'do-not-merge' label and is in this merge group. Fix: resolve what the label holds the merge for; a person then removes it. An agent leaves it in place and reports that the pull request waits. Not a fix: removing or renaming the label without that person."
expect_log "queued pull request #${pr_number} fails the contract"
expect_gh_call "-F number=${pr_number} -f branch=main -i"
echo 'case: a merge group with a good title passes, skips linkage, and writes nothing'
set_pull 'feat: add check-contract' 'no linkage' someone ''
set_queue "1:${pr_number}::feat: add check-contract"
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_no_gh_call '-X POST repos/'
expect_no_gh_call '-X DELETE'
echo 'case: a merge group with a non-conventional title fails and writes nothing'
set_pull 'wip: no conventional title' 'no linkage' someone ''
set_queue "1:${pr_number}::wip: no conventional title"
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_output 'title=fail'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_log 'does not follow Conventional Commits: "wip: no conventional title"'
expect_no_gh_call '-X POST repos/'
expect_no_gh_call '-X DELETE'
clear_queue

echo 'case: a merge group with an unparsable head ref fails closed'
for bad_ref in '' refs/heads/main 'refs/heads/gh-readonly-queue/main/pr-x-0123456789abcdef0123456789abcdef01234567' 'gh-readonly-queue/main/pr-7-abc'; do
  run_case 1 PR_NUMBER="$pr_number" EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$bad_ref"
  expect_output 'do-not-merge=fail'
  expect_log 'cannot read a pull request number from the merge-group head ref'
  expect_log 'which GitHub writes as gh-readonly-queue/<base branch>/pr-<number>-<commit SHA>. Fix: run this action only on the merge_group event that GitHub sends, and queue the pull request again.'
  expect_no_gh_calls_at_all
done

echo 'case: a merge group whose pull request cannot be read fails closed'
printf '%s\n' 'gh: Not Found (HTTP 404)' >"$fixtures/${pull_key}.err"
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_log "could not read pull request ${repository}#${pr_number} (HTTP 404)"
rm -f -- "$fixtures/${pull_key}.err"

echo 'case: every configured type is accepted, including security'
for type in build chore ci docs feat fix perf refactor revert security style test; do
  set_pull "${type}: do the thing" "$conforming_body" someone ''
  run_case 0
  expect_output 'title=pass'
done

echo 'case: an unknown type fails and the error names the allowed types'
set_pull 'wip: do the thing' "$conforming_body" someone ''
run_case 1
expect_output 'title=fail'
expect_log 'does not follow Conventional Commits: "wip: do the thing"'
expect_log 'allowed types: build, chore, ci, docs, feat, fix, perf, refactor, revert, security, style, test'

echo 'case: a missing colon, an empty subject, or an unquoted revert fails the title check'
for title in 'feat do the thing' 'feat: ' 'Revert the widget endpoint' 'Revert "' 'revert "feat: add the widget"'; do
  set_pull "$title" "$conforming_body" someone ''
  run_case 1
  expect_output 'title=fail'
done

echo 'case: the breaking-change marker, with and without a scope, and extra spaces after the colon are accepted'
for title in 'feat!: drop the legacy input' 'feat(api)!: drop the legacy input' 'feat:  two spaces'; do
  set_pull "$title" "$conforming_body" someone ''
  run_case 0
  expect_output 'title=pass'
done

echo 'case: the revert title GitHub writes is accepted, also when a scope is required'
for title in 'Revert "feat(api): add the widget"' 'Revert "Revert "feat: add the widget""'; do
  set_pull "$title" "$conforming_body" someone ''
  run_case 0
  expect_output 'title=pass'
  run_case 0 REQUIRE_SCOPE=true
  expect_output 'title=pass'
done

echo 'case: a scope is optional when require-scope is false'
set_pull 'feat(actions): add check-contract' "$conforming_body" someone ''
run_case 0
expect_output 'title=pass'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 0
expect_output 'title=pass'

echo 'case: a scope is mandatory when require-scope is true'
set_pull 'feat(actions): add check-contract' "$conforming_body" someone ''
run_case 0 REQUIRE_SCOPE=true
expect_output 'title=pass'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 1 REQUIRE_SCOPE=true
expect_output 'title=fail'
expect_log 'a scope is REQUIRED'

echo 'case: the do-not-merge label fails the step'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do-not-merge'
run_case 1
expect_output 'do-not-merge=fail'
expect_log "::error::check-contract: this PR carries the 'do-not-merge' label. Fix: resolve what the label holds the merge for; a person then removes it. An agent leaves it in place and reports that the pull request waits. Not a fix: removing or renaming the label without that person."

echo 'case: an unrelated label does not block'
set_pull 'feat: add check-contract' "$conforming_body" someone 'documentation,do-not-merge-later'
run_case 0
expect_output 'do-not-merge=pass'

echo 'case: the blocking label name is configurable'
set_pull 'feat: add check-contract' "$conforming_body" someone 'hold'
run_case 1 DO_NOT_MERGE_LABEL=hold
expect_output 'do-not-merge=fail'

echo 'case: all three outputs are emitted even when the title check fails'
set_pull 'wip: no type here' "$conforming_body" someone 'do-not-merge'
run_case 1
expect_output 'title=fail'
expect_output 'do-not-merge=fail'
expect_output 'linkage=pass'

echo 'case: an attacker-controlled title is escaped inside the annotation'
set_comments '[]'
set_pull 'wip: 100% broken'$'\n''::set-output name=x::y' "$conforming_body" someone ''
run_case 1
expect_output 'title=fail'
expect_log '100%25 broken'
expect_log '%0A::set-output'

echo 'case: a malformed repository is rejected before any API call'
run_case 1 REPOSITORY='melodic-software/ci-workflows/../other'
expect_log '::error::check-contract: repository must be OWNER/REPO'
expect_no_gh_calls_at_all

echo 'case: a non-numeric pr-number is rejected before any API call'
run_case 1 PR_NUMBER='7/../8'
expect_log '::error::check-contract: pr-number must be a positive integer'
expect_no_gh_calls_at_all

echo 'case: a blocking label containing spaces is accepted and matched exactly'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do not merge'
run_case 1 'DO_NOT_MERGE_LABEL=do not merge'
expect_output 'do-not-merge=fail'
expect_log "::error::check-contract: this PR carries the 'do not merge' label. Fix: resolve what the label holds the merge for; a person then removes it."

echo 'case: a similar label containing spaces does not block'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do not merge yet'
run_case 0 'DO_NOT_MERGE_LABEL=do not merge'
expect_output 'do-not-merge=pass'

echo 'case: action.yml still wires every consolidated input this harness exercises'
action_metadata="$script_directory/action.yml"
for input_name in token repository pr-number exempt-authors enforce-hold-label allow-forks options-json; do
  if ! grep -qE "^  ${input_name}:" "$action_metadata"; then
    fail_case "action.yml declares no '${input_name}' input"
  fi
done
for environment_name in GH_TOKEN REPOSITORY PR_NUMBER ENFORCE_HOLD_LABEL EXEMPT_AUTHORS ALLOW_FORKS OPTIONS_JSON EVENT_NAME MERGE_GROUP_HEAD_REF PR_HEAD_REPO_ID PR_HEAD_REPO_FULL_NAME PR_BASE_REPO_ID PR_BASE_REPO_FULL_NAME; do
  if ! grep -qF "        ${environment_name}: " "$action_metadata"; then
    fail_case "action.yml does not pass '${environment_name}' to run.sh"
  fi
done
for output_name in title do-not-merge linkage hold fork; do
  if ! grep -qE "^  ${output_name}:" "$action_metadata"; then
    fail_case "action.yml declares no '${output_name}' output"
  fi
done
echo 'case: options-json populates policy overrides and rejects invalid payloads'
set_pull 'feat(core): add options-json' "$conforming_body" someone ''
run_case 0 'OPTIONS_JSON={"require-scope":true,"linkage-mode":"enforce"}'
expect_output 'title=pass'
expect_output 'linkage=pass'
set_pull 'feat: missing scope' "$conforming_body" someone ''
run_case 1 'OPTIONS_JSON={"require-scope":true}'
expect_output 'title=fail'
run_case 1 'OPTIONS_JSON={bad-json'
expect_log '::error::check-contract: options-json must be a JSON object'
run_case 1 'OPTIONS_JSON={"unknown-key":"value"}'
expect_log '::error::check-contract: options-json contains unsupported key(s): unknown-key'
summary_file="$temporary_directory/step-summary"
echo 'case: a passing run writes the contract summary table and plain api-calls log line'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
: >"$summary_file"
run_case 0 GITHUB_STEP_SUMMARY="$summary_file"
expect_log 'api-calls github-token=1 graphql=1'
expect_no_log '::notice title=api-calls::'
for expected_summary in '### Pull Request Contract (PR #7)' "| Conventional Title | \`pass\` |" "| Issue Linkage (advisory) | \`pass\` |"; do
  grep -qxF -- "$expected_summary" "$summary_file" || fail_case "missing summary line '${expected_summary}':" "$summary_file"
done
! grep -qi 'api.calls' "$summary_file" || fail_case 'the summary repeats the api-calls log line' "$summary_file"
[[ "$(tail -n1 "$log_file")" == 'api-calls github-token=1 graphql=1' ]] || fail_case 'expected the plain api-calls line as the last log line' "$log_file"
echo 'case: a run that fails on three 500s still reports all three reads'
printf '3\n' >"$fixtures/${pull_key}.fail-times"
run_case 1
expect_log 'api-calls github-token=3 graphql=3'
rm -f -- "$fixtures/${pull_key}.fail-times"
echo 'case: a 304 answer counts as not-modified, not as a request'
set_pull 'feat: add check-contract' 'no linkage here' someone ''
printf 'HTTP/2.0 304 Not Modified\r\n' >"$fixtures/POST_${comments_key}.headers"
run_case 0
expect_gh_call "-X POST repos/${repository}/issues/${pr_number}/comments"
expect_log "api-calls github-token=$(($(wc -l <"$gh_log") - 1)) not-modified=1 graphql=1"
rm -f -- "$fixtures/POST_${comments_key}.headers"
echo 'case: a paginated listing counts one request per page'
set_pull 'feat: add check-contract' 'no linkage here' someone ''
set_comments '[]'
comments_beyond_one_page
printf '[[%s],[%s],[%s]]' "$(user_comment 1 a)" "$(user_comment 2 b)" "$(user_comment 3 c)" >"$fixtures/GET_${comments_key}.pages.json"
run_case 0
expect_gh_call "-X GET repos/${repository}/issues/${pr_number}/comments"
expect_log "api-calls github-token=$(($(wc -l <"$gh_log") - 1 + 3)) graphql=1"
rm -f -- "$fixtures/GET_${comments_key}.pages.json"
set_comments '[]'
echo 'case: an unwritable step summary changes neither the exit status nor the api-calls log'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 0 GITHUB_STEP_SUMMARY="$temporary_directory"
expect_log 'api-calls github-token=1 graphql=1'
expect_no_log 'Is a directory'

report_contract_tests 'check-contract'
