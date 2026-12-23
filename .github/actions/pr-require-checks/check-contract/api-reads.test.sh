#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

labels_key="repos_melodic-software_ci-workflows_issues_${pr_number}_labels"

expect_sends() {
  local actual=0
  if [[ -f "$calls/${1}.count" ]]; then
    actual="$(cat "$calls/${1}.count")"
  fi
  if [[ "$actual" != "$2" ]]; then
    fail_case "expected $2 send(s) of ${1}, got ${actual}" "$gh_log"
  fi
}

echo 'case: a pull-request read that fails with a 5xx is sent again'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '1\n' >"$fixtures/${pull_key}.fail-times"
run_case 0
expect_output 'linkage=pass'
expect_sends "$pull_key" 2
expect_log "POST graphql failed (HTTP 500); sending it again in 0s (attempt 2 of 3)."
rm -f -- "$fixtures/${pull_key}.fail-times"

echo 'case: a pull-request read is sent at most three times'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '99\n' >"$fixtures/${pull_key}.fail-times"
run_case 1
expect_sends "$pull_key" 3
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 500)"
rm -f -- "$fixtures/${pull_key}.fail-times"

echo 'case: a comment create that fails with a 5xx is sent once'
set_comments '[]'
set_pull 'feat: add check-contract' 'nothing here' someone ''
printf '1\n' >"$fixtures/POST_${comments_key}.fail-times"
run_case 0
expect_sends "POST_${comments_key}" 1
expect_log '::notice::check-contract: upserting the linkage comment was refused (HTTP 500); continuing without it'
rm -f -- "$fixtures/POST_${comments_key}.fail-times"

echo 'case: an advisory comment edit that fails with a 5xx is sent once'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstale text')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
printf '1\n' >"$fixtures/PATCH_repos_melodic-software_ci-workflows_issues_comments_1001.fail-times"
run_case 0
expect_sends PATCH_repos_melodic-software_ci-workflows_issues_comments_1001 1
expect_log '::notice::check-contract: upserting the linkage comment was refused (HTTP 500); continuing without it'
rm -f -- "$fixtures/PATCH_repos_melodic-software_ci-workflows_issues_comments_1001.fail-times"

echo 'case: a GraphQL mutation that fails with a 5xx is sent once, a query again'
for query in 'mutation { addLabelsToLabelable { clientMutationId } }' 'query { viewer { login } }'; do
  rm -rf -- "$calls"
  mkdir -p "$calls"
  printf '1\n' >"$fixtures/${pull_key}.fail-times"
  # shellcheck disable=SC2016 # The inner script expands its own variables.
  env PATH="$shim_directory:$PATH" GH_LOG="$gh_log" GH_FIXTURES="$fixtures" GH_CALLS="$calls" SLEEP_LOG="$sleep_log" \
    TMPDIR="$temporary_directory" GH_API_RETRY_BASE_SECONDS=0 QUERY="$query" GH_API_SH="$script_directory/../gh-api.sh" \
    bash -c 'set -euo pipefail
      scratch="$(mktemp -d)"
      gh_stdout="$scratch/out" gh_stderr="$scratch/err" gh_headers="$scratch/headers"
      escape_annotation() { printf "%s" "$1"; }
      source "$GH_API_SH"
      gh_api POST graphql -f query="$QUERY" || true' >"$log_file" 2>&1
  case "$query" in
    mutation*) expect_sends "$pull_key" 1 ;;
    *) expect_sends "$pull_key" 2 ;;
  esac
  rm -f -- "$fixtures/${pull_key}.fail-times"
done

echo 'case: an unreadable pull request fails loudly'
mv -- "$fixtures/${pull_key}.json" "$fixtures/${pull_key}.json.bak"
printf '%s\n' 'gh: Not Found (HTTP 404)' >"$fixtures/${pull_key}.err"
run_case 1
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 404)"
rm -f -- "$fixtures/${pull_key}.err"
mv -- "$fixtures/${pull_key}.json.bak" "$fixtures/${pull_key}.json"

primary_limit_message='gh: API rate limit exceeded for installation ID 1 (HTTP 403)'

echo 'case: a rate-limited pull request read reports its headers, waits until the reset, and retries once'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '%s\n' "$primary_limit_message" >"$fixtures/${pull_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 20\r\n' >"$fixtures/${pull_key}.1.headers"
run_case 0
expect_log "::warning::POST graphql returned HTTP 403 (rate-limit): API rate limit exceeded for installation ID 1; x-ratelimit-remaining=0 x-ratelimit-reset=20 retry-after=absent"
expect_log 'waiting 20s, then retrying once.'
expect_output 'title=pass'
if [[ "$(cat "$sleep_log")" != 20 ]]; then
  fail_case "expected one 20s sleep, got: $(cat "$sleep_log")"
fi
rm -f -- "$fixtures/${pull_key}.1.err" "$fixtures/${pull_key}.1.headers"

echo 'case: a pull request read whose reset is beyond the cap fails closed at once'
printf '%s\n' "$primary_limit_message" >"$fixtures/${pull_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 900\r\n' >"$fixtures/${pull_key}.1.headers"
run_case 1 RATE_LIMIT_WAIT_SECONDS=60
expect_log 'needs a 900s wait, more than the 60s left of rate-limit-wait-seconds (60); not waiting. The limit resets at 900 (1970-01-01T00:15:00Z).'
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 403): rate limited past rate-limit-wait-seconds"
if [[ -s "$sleep_log" ]]; then
  fail_case "expected no sleep, got: $(cat "$sleep_log")"
fi
rm -f -- "$fixtures/${pull_key}.1.err" "$fixtures/${pull_key}.1.headers"

echo 'case: a permission 403 on an advisory write names no rate limit and keeps the exit code'
set_pull 'feat: add check-contract' 'no linkage here' someone ''
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/POST_${labels_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Accepted-Github-Permissions: issues=write; pull_requests=write\r\n' >"$fixtures/POST_${labels_key}.1.headers"
run_case 0
expect_log 'returned HTTP 403 (permission): Resource not accessible by integration; x-ratelimit-remaining=absent x-ratelimit-reset=absent retry-after=absent x-accepted-github-permissions=issues=write; pull_requests=write'
expect_log '::notice::check-contract: adding the linkage label was refused (HTTP 403); continuing without it'
rm -f -- "$fixtures/POST_${labels_key}.1.err" "$fixtures/POST_${labels_key}.1.headers"

echo 'case: a rate-limited marker comment read on a conforming pull request posts nothing'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
set_comments '[]'
comments_beyond_one_page
printf '%s\n' "$primary_limit_message" >"$fixtures/GET_${comments_key}.1.err"
run_case 0
expect_log "::warning::GET repos/${repository}/issues/${pr_number}/comments returned HTTP 403 (rate-limit)"
expect_log 'is rate limited; waiting 60s, then retrying once.'
expect_no_gh_call "-X POST repos/${repository}/issues/${pr_number}/comments"
expect_no_gh_call '-X PATCH'
if [[ "$(cat "$sleep_log")" != 60 ]]; then
  fail_case "expected one 60s sleep, got: $(cat "$sleep_log")"
fi
rm -f -- "$fixtures/GET_${comments_key}.1.err"

echo 'case: the marker comment read and write share one rate-limit-wait-seconds budget'
set_pull 'feat: add check-contract' 'no linkage here' someone ''
printf '%s\n' "$primary_limit_message" >"$fixtures/GET_${comments_key}.1.err"
printf '%s\n' "$primary_limit_message" >"$fixtures/POST_${comments_key}.1.err"
run_case 0
expect_log 'needs a 60s wait, more than the 0s left of rate-limit-wait-seconds (60); not waiting.'
expect_log '::notice::check-contract: upserting the linkage comment was refused (HTTP 403); continuing without it'
if [[ "$(cat "$sleep_log")" != 60 ]]; then
  fail_case "expected one 60s sleep, got: $(cat "$sleep_log")"
fi
rm -f -- "$fixtures/GET_${comments_key}.1.err" "$fixtures/POST_${comments_key}.1.err"
set_comments '[]'

echo 'case: a GraphQL RATE_LIMITED error on HTTP 200 is reported as a rate limit, waited out, and retried'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '{"data":null,"errors":[{"type":"RATE_LIMITED","message":"API rate limit already exceeded for installation ID 1."}]}' >"$fixtures/${pull_key}.1.json"
printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 20\r\nX-Ratelimit-Resource: graphql\r\n' >"$fixtures/${pull_key}.1.headers"
run_case 0
expect_log '::warning::POST graphql returned HTTP 200 with GraphQL error RATE_LIMITED (rate-limit): API rate limit already exceeded for installation ID 1.; x-ratelimit-remaining=0 x-ratelimit-reset=20'
expect_log 'waiting 20s, then retrying once.'
expect_output 'title=pass'
expect_output 'linkage=pass'
if [[ "$(cat "$sleep_log")" != 20 ]]; then
  fail_case "expected one 20s sleep, got: $(cat "$sleep_log")"
fi

echo 'case: a GraphQL RATE_LIMITED error beyond the cap fails closed as a rate limit'
printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 900\r\n' >"$fixtures/${pull_key}.1.headers"
run_case 1
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 200): rate limited past rate-limit-wait-seconds"
rm -f -- "$fixtures/${pull_key}".1.*

echo 'case: a GraphQL label page that does not hold every label fails closed'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
jq '.data.repository.pullRequest.labels.totalCount = 101' "$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
run_case 1
expect_log "::error::check-contract: pull request ${repository}#${pr_number} read over GraphQL lacks its title, body or complete label list; failing closed"
expect_no_output 'do-not-merge=pass'

echo 'case: a GraphQL read missing its label nodes fails closed'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do-not-merge'
jq 'del(.data.repository.pullRequest.labels.nodes)' "$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
run_case 1
expect_log 'read over GraphQL lacks its title, body or complete label list; failing closed'
expect_no_output 'do-not-merge=pass'

echo 'case: a GraphQL read with no pull request in its data fails closed'
printf '{"data":{"repository":{"pullRequest":null}}}' >"$fixtures/${pull_key}.json"
run_case 1
expect_log 'read over GraphQL lacks its title, body or complete label list; failing closed'
expect_no_log 'does not follow Conventional Commits'

echo 'case: a GraphQL FORBIDDEN error beside a complete pull request fails closed'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
jq '.errors = [{"type":"FORBIDDEN","message":"Resource not accessible by integration"}]' "$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
printf 'HTTP/2.0 200 OK\r\n' >"$fixtures/${pull_key}.headers"
: >"$fixtures/${pull_key}.exit0"
run_case 1
expect_log 'POST graphql returned HTTP 200 with GraphQL error FORBIDDEN (permission)'
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 200)"
expect_no_output 'title=pass'
rm -f -- "$fixtures/${pull_key}.headers" "$fixtures/${pull_key}.exit0"
set_pull 'feat: add check-contract' "$conforming_body" someone ''

echo 'case: a GraphQL error under a malformed status line reports an unknown status'
jq '.errors = [{"type":"INTERNAL","message":"Something went wrong."}]' "$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
printf 'HTTP/2.0 2OO-bogus\r\n' >"$fixtures/${pull_key}.headers"
run_case 1
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP unknown): Something went wrong."
expect_no_log '2OO-bogus'
rm -f -- "$fixtures/${pull_key}.headers"
set_pull 'feat: add check-contract' "$conforming_body" someone ''

echo 'case: a Bot author read over GraphQL matches its REST login in exempt-authors'
set_pull 'build: bump a dependency' 'Bumps a thing.' 'dependabot[bot]' ''
run_case 0 'EXEMPT_AUTHORS=dependabot[bot]'
expect_output 'linkage=exempt'

echo 'case: a conforming pull request makes no REST read'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstale failure text')]"
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 0
expect_gh_call "DELETE repos/${repository}/issues/comments/1001"
if [[ "$(grep -c -- '-X GET ' "$gh_log" || true)" -ne 0 || "$(grep -c -- '-X POST graphql ' "$gh_log" || true)" -ne 1 ]]; then
  fail_case 'expected no REST read and one GraphQL read, got:' "$gh_log"
fi

echo 'case: a failing pull request reads its marker comment from the GraphQL read'
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_gh_call "PATCH repos/${repository}/issues/comments/1001"
expect_no_gh_call '-X GET '
set_comments '[]'

report_contract_tests 'check-contract api-reads'
