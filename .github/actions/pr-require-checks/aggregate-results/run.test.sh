#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

failures=0
log_file="$temporary_directory/log"
gh_log="$temporary_directory/gh-calls.log"
fixtures="$temporary_directory/fixtures"
calls="$temporary_directory/calls"
shim_directory="$temporary_directory/bin"
mkdir -p "$fixtures" "$calls" "$shim_directory"

sha=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef
repository=melodic-software/ci-workflows

fail_prefix="::error::no successful ci-lanes status on ${sha}; "
absent_remedy='if a full run on this SHA is in flight, its ci-status check supersedes this one; otherwise re-run the full workflow'
failure_remedy="the lanes verdict is failure; fix the failing lane, or re-run that run's failed jobs if the failure was transient"
writer_failure_remedy="the lanes verdict is failure (https://github.com/${repository}/actions/runs/4000); fix the failing lane, or re-run that run's failed jobs if the failure was transient"
pending_remedy='full run on this SHA is still in flight, and its own ci-status check supersedes this one when it finishes. Re-run that run only if it was cancelled'
manual_closing="Once ci-lanes on ${sha} is success, re-run this run instead."
automatic_closing="A full run that records ci-lanes=success on ${sha} re-runs this run; re-run it yourself only if it stays red after that."

clock_file="$temporary_directory/clock"
sleep_log="$temporary_directory/sleep.log"
cat >"$shim_directory/sleep" <<'SLEEP_SHIM'
#!/usr/bin/env bash
printf '%s\n' "$1" >>"$SLEEP_LOG"
printf '%s\n' "$(($(cat "$FAKE_CLOCK") + $1))" >"$FAKE_CLOCK"
SLEEP_SHIM
chmod +x "$shim_directory/sleep"
cat >"$shim_directory/date" <<'DATE_SHIM'
#!/usr/bin/env bash
if [[ "$*" != '+%s' ]]; then
  echo "date shim: only +%s is supported, got: $*" >&2
  exit 1
fi
cat "$FAKE_CLOCK"
DATE_SHIM
chmod +x "$shim_directory/date"

cat >"$shim_directory/gh" <<'SHIM'
#!/usr/bin/env bash
set -uo pipefail

printf '%s\n' "$*" >>"$GH_LOG"

method=GET
path=""
input=""
slurp=false
include=false
seen_api=false
if_none_match=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    api)
      seen_api=true
      shift
      ;;
    -H)
      if [[ "$2" == 'If-None-Match: '* ]]; then
        if_none_match="${2#If-None-Match: }"
      fi
      shift 2
      ;;
    -X)
      method="$2"
      shift 2
      ;;
    --input)
      input="$2"
      shift 2
      ;;
    --slurp)
      slurp=true
      shift
      ;;
    -i | --include)
      include=true
      shift
      ;;
    -*)
      shift
      ;;
    *)
      if [[ "$seen_api" == true && -z "$path" ]]; then
        path="$1"
      fi
      shift
      ;;
  esac
done

# Fixture keys ignore the query string, so `?per_page=100` does not need a
# fixture of its own.
path="${path%%\?*}"
key="${method}_${path//\//_}"
if [[ -n "$input" && -f "$input" ]]; then
  cp -- "$input" "$GH_CALLS/${key}.input.json"
elif [[ "$input" == "-" ]]; then
  cat >"$GH_CALLS/${key}.input.json"
fi

count_file="$GH_CALLS/${key}.count"
call_number=1
if [[ -f "$count_file" ]]; then
  call_number="$(($(cat "$count_file") + 1))"
fi
printf '%s\n' "$call_number" >"$count_file"

etag=""
for etag_file in "$GH_FIXTURES/${key}.${call_number}.etag" "$GH_FIXTURES/${key}.etag"; do
  if [[ -f "$etag_file" ]]; then
    etag="$(cat "$etag_file")"
    break
  fi
done
if [[ "$include" == true && -n "$etag" ]]; then
  if [[ "$if_none_match" == "$etag" ]]; then
    printf 'HTTP/2.0 304 Not Modified\r\nEtag: %s\r\n\r\n' "$etag"
    echo 'gh: HTTP 304' >&2
    exit 1
  fi
  printf 'HTTP/2.0 200 OK\r\nEtag: %s\r\n\r\n' "$etag"
elif [[ "$include" == true ]]; then
  for headers in "$GH_FIXTURES/${key}.${call_number}.headers" "$GH_FIXTURES/${key}.headers"; do
    if [[ -f "$headers" ]]; then
      cat "$headers"
      printf '\r\n'
      break
    fi
  done
fi

if [[ -f "$GH_FIXTURES/${key}.advance" ]]; then
  printf '%s\n' "$(($(cat "$FAKE_CLOCK") + $(cat "$GH_FIXTURES/${key}.advance")))" >"$FAKE_CLOCK"
fi

fail_times="$GH_FIXTURES/${key}.fail-times"
if [[ -f "$fail_times" ]]; then
  remaining="$(cat "$fail_times")"
  if [[ "$remaining" -gt 0 ]]; then
    printf '%s\n' "$((remaining - 1))" >"$fail_times"
    echo "gh: Internal Server Error (HTTP 500)" >&2
    exit 1
  fi
fi

# Fail one specific call to a key, or a range `<first>-<last>` of them, while
# every other call to it succeeds, which `.fail-times` (always the FIRST n)
# cannot express. A read that fails part way through the poll loop is a
# different path from one that fails on entry; a read whose every send fails
# takes a range of three, since `gh_api` sends a 5xx read three times.
fail_on_call="$GH_FIXTURES/${key}.fail-on-call"
if [[ -f "$fail_on_call" ]]; then
  IFS=- read -r fail_first fail_last <"$fail_on_call"
  if [[ "$call_number" -ge "$fail_first" && "$call_number" -le "${fail_last:-$fail_first}" ]]; then
    echo "gh: Internal Server Error (HTTP 500)" >&2
    exit 1
  fi
fi

if [[ -f "$GH_FIXTURES/${key}.${call_number}.err" ]]; then
  cat "$GH_FIXTURES/${key}.${call_number}.err" >&2
  exit 1
fi

if [[ -f "$GH_FIXTURES/${key}.err" ]]; then
  cat "$GH_FIXTURES/${key}.err" >&2
  exit 1
fi

# Pagination as `gh` does it: `<key>.pages.json` holds an array of pages, which
# `--slurp` prints as one array and a bare `--paginate` prints one page after
# another. A one-page fixture is wrapped the same way under `--slurp`.
if [[ -f "$GH_FIXTURES/${key}.pages.json" ]]; then
  if [[ "$slurp" == true ]]; then
    cat "$GH_FIXTURES/${key}.pages.json"
  else
    jq -c '.[]' "$GH_FIXTURES/${key}.pages.json"
  fi
  exit 0
fi

body='{}'
if [[ -f "$GH_FIXTURES/${key}.${call_number}.json" ]]; then
  body="$(cat "$GH_FIXTURES/${key}.${call_number}.json")"
elif [[ -f "$GH_FIXTURES/${key}.json" ]]; then
  body="$(cat "$GH_FIXTURES/${key}.json")"
fi
if [[ "$slurp" == true ]]; then
  printf '[%s]\n' "$body"
else
  printf '%s\n' "$body"
fi
# A GraphQL body with an `errors` array, as gh 2.102.0 prints one: the body on
# stdout, `gh: <first message>` with no "(HTTP nnn)" on stderr, and exit 1.
if jq -e 'type == "object" and ((.errors // []) | length > 0)' <<<"$body" >/dev/null 2>&1; then
  printf 'gh: %s\n' "$(jq -r '.errors[0].message // ""' <<<"$body")" >&2
  exit 1
fi
SHIM
chmod +x "$shim_directory/gh"

run_case() {
  local expected_status="$1" results="$2" treat_skipped_as="$3" contract_only="$4"
  local same_repo="${5-true}"
  shift $(($# > 5 ? 5 : $#))
  local actual_status
  : >"$gh_log"
  : >"$sleep_log"
  printf '0\n' >"$clock_file"
  rm -rf -- "$calls"
  mkdir -p "$calls"
  set +e
  env \
    PATH="$shim_directory:$PATH" \
    GH_LOG="$gh_log" \
    GH_FIXTURES="$fixtures" \
    GH_CALLS="$calls" \
    FAKE_CLOCK="$clock_file" \
    SLEEP_LOG="$sleep_log" \
    GH_TOKEN=fixture-token \
    RESULTS="$results" \
    TREAT_SKIPPED_AS="$treat_skipped_as" \
    CONTRACT_ONLY="$contract_only" \
    SAME_REPO="$same_repo" \
    STATUS_CONTEXT=ci-lanes \
    CARRY_FORWARD_WAIT_SECONDS=0 \
    RERUN_CONTRACT_ONLY_SIBLINGS=false \
    RECORD_PENDING=false \
    YIELD_TO_FULL_RUN=false \
    REPOSITORY="$repository" \
    SHA="$sha" \
    GH_API_RETRY_BASE_SECONDS=0 \
    GITHUB_SERVER_URL=https://github.com \
    GITHUB_RUN_ID=4242 \
    GITHUB_EVENT_NAME=pull_request \
    RUNNER_NAME="$own_runner" \
    STEP_NAME= \
    JOB_CHECK_RUN_ID= \
    "$@" \
    bash "$script_directory/run.sh" >"$log_file" 2>&1
  actual_status=$?
  set -e
  if [[ "$actual_status" -ne "$expected_status" ]]; then
    fail_case "expected exit $expected_status, got $actual_status" "$log_file"
  fi
}

fail_case() {
  echo "FAIL: $1"
  shift
  [[ $# -eq 0 ]] || cat -- "$@"
  failures=$((failures + 1))
}

expect_log() {
  if ! grep -qF -- "$1" "$log_file"; then
    fail_case "expected log to contain '$1', got:" "$log_file"
  fi
}

expect_no_log() {
  if grep -qF -- "$1" "$log_file"; then
    fail_case "expected log NOT to contain '$1', got:" "$log_file"
  fi
}

expect_gh_call() {
  if ! grep -qF -- "$1" "$gh_log"; then
    fail_case "expected a gh call matching '$1', got:" "$gh_log"
  fi
}

expect_no_gh_call() {
  if grep -qF -- "$1" "$gh_log"; then
    fail_case "expected NO gh call matching '$1', got:" "$gh_log"
  fi
}

expect_gh_call_before() {
  local first="$1" second="$2" first_line second_line
  first_line="$(grep -nF -- "$first" "$gh_log" | head -n1 | cut -d: -f1)"
  second_line="$(grep -nF -- "$second" "$gh_log" | head -n1 | cut -d: -f1)"
  if [[ -z "$first_line" || -z "$second_line" || "$first_line" -ge "$second_line" ]]; then
    fail_case "expected a gh call matching '$first' before one matching '$second', got:" "$gh_log"
  fi
}

expect_status_reads() {
  local actual=0
  local count_file="$calls/GET_repos_melodic-software_ci-workflows_commits_${sha}_statuses.count"
  if [[ -f "$count_file" ]]; then
    actual="$(cat "$count_file")"
  fi
  if [[ "$actual" -ne "$1" ]]; then
    fail_case "expected $1 status read(s), got $actual" "$gh_log"
  fi
}

expect_calls() {
  local actual=0
  if [[ -f "$calls/${1}.count" ]]; then
    actual="$(cat "$calls/${1}.count")"
  fi
  if [[ "$actual" -ne "$2" ]]; then
    fail_case "expected $2 call(s) to ${1}, got $actual" "$gh_log"
  fi
}

expect_no_sleep() {
  if [[ -s "$sleep_log" ]]; then
    fail_case 'expected no sleep, got:' "$sleep_log"
  fi
}

expect_no_gh_calls_at_all() {
  if [[ -s "$gh_log" ]]; then
    fail_case 'expected NO gh calls at all, got:' "$gh_log"
  fi
}

expect_status_payload() {
  local payload="$calls/POST_repos_melodic-software_ci-workflows_statuses_${sha}.input.json"
  if [[ ! -f "$payload" ]]; then
    fail_case "expected a recorded status payload, none written" "$gh_log"
  elif ! grep -qF -- "$1" "$payload"; then
    fail_case "expected status payload to contain '$1', got:" "$payload"
  fi
}

status_list() {
  printf '%s' "$1" >"$fixtures/GET_repos_melodic-software_ci-workflows_commits_${sha}_statuses.json"
}

bot_status() {
  printf '{"id":%s,"context":"ci-lanes","state":"%s","creator":{"login":"github-actions[bot]","type":"Bot"}}' "$1" "$2"
}

user_status() {
  printf '{"id":%s,"context":"ci-lanes","state":"%s","creator":{"login":"a-collaborator","type":"User"}}' "$1" "$2"
}

writer_status() {
  printf '{"id":%s,"context":"ci-lanes","state":"%s","created_at":"%s","target_url":"https://github.com/%s/actions/runs/%s","creator":{"login":"github-actions[bot]","type":"Bot"}}' \
    "$1" "$2" "$3" "$repository" "$4"
}

full_run_success() {
  writer_status "$1" success 2026-09-05T12:00:05Z 4100
}

run_of_workflow() {
  printf '{"id":%s,"workflow_id":%s,"head_sha":"%s"}' "$1" "$2" "${3:-$sha}" \
    >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_${1}.json"
}
run_of_workflow 4100 777
run_of_workflow 4000 777

own_runner='GitHub Actions 7'
own_gate_job='{"id":9100,"name":"ci-status","status":"in_progress","conclusion":null,"runner_name":"GitHub Actions 7","steps":[{"name":"Check the pull-request contract","status":"completed","conclusion":"success"},{"name":"Aggregate lane results","status":"in_progress","conclusion":null}]}'
writer_gate_job() {
  if [[ "$1" == running ]]; then
    printf '{"name":"ci-status","status":"in_progress","conclusion":null,"steps":[{"name":"Aggregate lane results","status":"in_progress","conclusion":null}]}'
  else
    printf '{"name":"ci-status","status":"completed","conclusion":"%s","steps":[{"name":"Check the pull-request contract","status":"completed","conclusion":"%s"},{"name":"Aggregate lane results","status":"completed","conclusion":"%s"}]}' \
      "${2:-$1}" "${2:-success}" "$1"
  fi
}
writer_jobs() {
  printf '{"jobs":[{"name":"lint","status":"completed","conclusion":"success","steps":[]},%s]}' "$(writer_gate_job "$2" "${3:-}")" \
    >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_${1}_jobs.json"
}
install_step_fixtures() {
  printf '{"jobs":[{"name":"lint","conclusion":"skipped"},%s]}' "$own_gate_job" \
    >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4242_jobs.json"
  writer_jobs 4100 success
  writer_jobs 4000 success
}
install_step_fixtures

statuses_key="GET_repos_melodic-software_ci-workflows_commits_${sha}_statuses"
current_run_key='GET_repos_melodic-software_ci-workflows_actions_runs_4242'
graphql_key='POST_graphql'
workflow_runs_key='GET_repos_melodic-software_ci-workflows_actions_workflows_777_runs'
current_run_created_at='2026-09-05T12:00:30Z'

status_list_on_call() {
  printf '%s' "$2" >"$fixtures/${statuses_key}.${1}.json"
}

clear_status_fixtures() {
  rm -f -- "$fixtures/${statuses_key}".*.json "$fixtures/${statuses_key}.json"
}

clear_run_fixtures() {
  rm -f -- "$fixtures/${current_run_key}".* "$fixtures/${workflow_runs_key}".* "$fixtures/${graphql_key}".*
}

run_resource() {
  printf '{"data":{"run":{"__typename":"%s","databaseId":%s,"workflow":{"databaseId":%s}}}}' "${3:-WorkflowRun}" "$1" "$2" \
    >"$fixtures/${graphql_key}.json"
}

current_run() {
  printf '{"id":4242,"workflow_id":777,"created_at":"%s"}' "$current_run_created_at" \
    >"$fixtures/${current_run_key}.json"
  run_resource 4242 777
}
current_run

workflow_runs() {
  printf '{"workflow_runs":%s}' "$1" >"$fixtures/${workflow_runs_key}.json"
}

workflow_runs_on_call() {
  printf '{"workflow_runs":%s}' "$2" >"$fixtures/${workflow_runs_key}.${1}.json"
}

run_entry() {
  printf '{"id":%s,"status":"%s","created_at":"%s"}' "$1" "$2" "$3"
}

attempt_entry() {
  printf '{"id":%s,"status":"%s","created_at":"%s","run_attempt":%s,"run_started_at":"%s"}' "$1" "$2" "$3" "$4" "$5"
}

earlier_full_run="$(run_entry 4000 in_progress 2026-09-05T12:00:00Z)"

echo 'case: full mode aggregates green lanes and records ci-lanes success'
run_case 0 'success success success' pass ''
expect_log 'All lanes passed or were skipped.'
expect_gh_call "POST repos/${repository}/statuses/${sha}"
expect_status_payload '"state": "success"'

echo 'case: full mode records ci-lanes failure naming the failing lane position'
run_case 1 'success success failure success' pass ''
expect_log 'A lane did not pass (result: failure).'
expect_status_payload '"state": "failure"'
expect_status_payload 'lane 3 of 4 did not pass (result: failure)'

echo 'case: full mode fails the run when the status write is refused after retries'
printf '%s\n' 99 >"$fixtures/POST_repos_melodic-software_ci-workflows_statuses_${sha}.fail-times"
run_case 1 'success success' pass ''
expect_log 'All lanes passed or were skipped.'
expect_log "::error::could not record ci-lanes on ${sha} (500); the calling job needs statuses: write"
expect_calls "POST_repos_melodic-software_ci-workflows_statuses_${sha}" 3
rm -f -- "$fixtures/POST_repos_melodic-software_ci-workflows_statuses_${sha}.fail-times"

echo 'case: full mode passes when the status write succeeds on the second attempt'
printf '%s\n' 1 >"$fixtures/POST_repos_melodic-software_ci-workflows_statuses_${sha}.fail-times"
run_case 0 'success success' pass ''
expect_log "POST repos/${repository}/statuses/${sha} failed (HTTP 500); sending it again in 0s (attempt 2 of 3)."
expect_log "Recorded ci-lanes=success on ${sha}."
rm -f -- "$fixtures/POST_repos_melodic-software_ci-workflows_statuses_${sha}.fail-times"

status_post_key="POST_repos_melodic-software_ci-workflows_statuses_${sha}"
primary_limit_message='gh: API rate limit exceeded for installation ID 1 (HTTP 403)'
clear_rate_limit_fixtures() {
  rm -f -- "$fixtures/${status_post_key}".*.err "$fixtures/${status_post_key}".*.headers
}

echo 'case: a primary-limit 403 reports status, message and headers, waits until the reset, and retries once'
printf '%s\n' "$primary_limit_message" >"$fixtures/${status_post_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 30\r\n' >"$fixtures/${status_post_key}.1.headers"
run_case 0 'success success' pass ''
expect_log "::warning::POST repos/${repository}/statuses/${sha} returned HTTP 403 (rate-limit): API rate limit exceeded for installation ID 1; x-ratelimit-remaining=0 x-ratelimit-reset=30 retry-after=absent"
expect_log 'rate limited; waiting 30s, then retrying once.'
expect_log "Recorded ci-lanes=success on ${sha}."
expect_no_log 'needs statuses: write'
if [[ "$(cat "$sleep_log")" != 30 ]]; then
  fail_case "expected one 30s sleep, got: $(cat "$sleep_log")"
fi
clear_rate_limit_fixtures

echo 'case: a call still rate limited after the wait fails closed without further retries'
printf '%s\n' "$primary_limit_message" >"$fixtures/${status_post_key}.1.err"
printf '%s\n' "$primary_limit_message" >"$fixtures/${status_post_key}.2.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 30\r\n' >"$fixtures/${status_post_key}.1.headers"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 3600\r\n' >"$fixtures/${status_post_key}.2.headers"
run_case 1 'success success' pass ''
expect_log 'x-ratelimit-remaining=0 x-ratelimit-reset=3600 retry-after=absent'
expect_log 'is still rate limited after the wait; not retrying.'
expect_log "::error::could not record ci-lanes on ${sha} (HTTP 403): rate limited past rate-limit-wait-seconds"
expect_no_log 'retrying in'
if [[ "$(cat "$calls/${status_post_key}.count")" != 2 ]]; then
  fail_case "expected 2 status writes, got $(cat "$calls/${status_post_key}.count")"
fi
clear_rate_limit_fixtures

echo 'case: a secondary-limit 429 with retry-after waits retry-after, not until the reset'
printf '%s\n' 'gh: You have exceeded a secondary rate limit. (HTTP 429)' >"$fixtures/${status_post_key}.1.err"
printf 'HTTP/2.0 429 Too Many Requests\r\nRetry-After: 7\r\nX-Ratelimit-Remaining: 12\r\nX-Ratelimit-Reset: 50\r\n' >"$fixtures/${status_post_key}.1.headers"
run_case 0 'success success' pass ''
expect_log 'returned HTTP 429 (rate-limit): You have exceeded a secondary rate limit.; x-ratelimit-remaining=12 x-ratelimit-reset=50 retry-after=7'
expect_log 'waiting 7s, then retrying once.'
if [[ "$(cat "$sleep_log")" != 7 ]]; then
  fail_case "expected one 7s sleep, got: $(cat "$sleep_log")"
fi
clear_rate_limit_fixtures

echo 'case: a reset with leading zeros is read as decimal'
printf '%s\n' "$primary_limit_message" >"$fixtures/${status_post_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 010\r\n' >"$fixtures/${status_post_key}.1.headers"
run_case 0 'success success' pass ''
expect_log 'waiting 10s, then retrying once.'
if [[ "$(cat "$sleep_log")" != 10 ]]; then
  fail_case "expected one 10s sleep, got: $(cat "$sleep_log")"
fi
clear_rate_limit_fixtures

echo 'case: an oversized retry-after or reset falls back to the 60s wait'
printf '%s\n' "$primary_limit_message" >"$fixtures/${status_post_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nRetry-After: 99999999999999999999\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 99999999999999999999\r\n' >"$fixtures/${status_post_key}.1.headers"
run_case 0 'success success' pass ''
expect_log 'waiting 60s, then retrying once.'
if [[ "$(cat "$sleep_log")" != 60 ]]; then
  fail_case "expected one 60s sleep, got: $(cat "$sleep_log")"
fi
clear_rate_limit_fixtures

echo 'case: a reset beyond rate-limit-wait-seconds fails closed at once and prints the reset time'
printf '%s\n' "$primary_limit_message" >"$fixtures/${status_post_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 600\r\n' >"$fixtures/${status_post_key}.1.headers"
run_case 1 'success success' pass '' true 'RATE_LIMIT_WAIT_SECONDS=60'
expect_log 'needs a 600s wait, more than the 60s left of rate-limit-wait-seconds (60); not waiting. The limit resets at 600 (1970-01-01T00:10:00Z).'
expect_log "::error::could not record ci-lanes on ${sha} (HTTP 403): rate limited past rate-limit-wait-seconds"
expect_no_sleep
clear_rate_limit_fixtures

echo 'case: a permission 403 names the scope, does not wait and is not resent'
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/${status_post_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Accepted-Github-Permissions: statuses=write\r\nX-Ratelimit-Remaining: 4999\r\n' >"$fixtures/${status_post_key}.1.headers"
run_case 1 'success success' pass ''
expect_log 'returned HTTP 403 (permission): Resource not accessible by integration; x-ratelimit-remaining=4999 x-ratelimit-reset=absent retry-after=absent x-accepted-github-permissions=statuses=write'
expect_log "::error::could not record ci-lanes on ${sha} (403); the calling job needs statuses: write"
expect_no_log 'rate limited'
expect_no_sleep
expect_calls "${status_post_key}" 1
clear_rate_limit_fixtures

echo 'case: an out-of-range rate-limit-wait-seconds is rejected'
run_case 1 'success success' pass '' true 'RATE_LIMIT_WAIT_SECONDS=3601'
expect_log '::error::rate-limit-wait-seconds must be an integer number of seconds from 0 to 3600, got: 3601'

echo 'case: treat-skipped-as pass lets a skipped lane through'
run_case 0 'success skipped success' pass ''
expect_log 'All lanes passed or were skipped.'
expect_status_payload '"state": "success"'

echo 'case: treat-skipped-as fail rejects a skipped lane'
run_case 1 'success skipped success' fail ''
expect_log 'A lane did not pass (result: skipped).'
expect_status_payload '"state": "failure"'

echo 'case: an unrecognized treat-skipped-as value is rejected'
run_case 1 'success' Fail ''
expect_log "::error::treat-skipped-as must be 'pass' or 'fail', got: Fail"
expect_no_gh_call 'statuses/'

echo 'case: empty results fails closed'
run_case 1 '   ' pass ''
expect_log '::error::results is required.'

echo 'case: contract-only false aggregates and records normally'
run_case 1 'success failure' pass false
expect_log 'A lane did not pass (result: failure).'
expect_status_payload '"state": "failure"'
expect_no_gh_call "commits/${sha}/status"

echo 'case: an empty contract-only input (push) aggregates normally'
run_case 0 'success success' pass ''
expect_log 'All lanes passed or were skipped.'
expect_no_gh_call "commits/${sha}/status"

echo 'case: an unrecognized contract-only value is rejected'
run_case 1 'success' pass True
expect_log "::error::contract-only must be 'true' or 'false', got: True"
expect_no_gh_call 'statuses/'

echo 'case: an unrecognized same-repo value is rejected'
run_case 1 'success' pass false yes
expect_log "::error::same-repo must be 'true' or 'false', got: yes"
expect_no_gh_call 'statuses/'

echo 'case: same-repo false skips the status write and passes on the lanes verdict'
run_case 0 'success success' pass false false
expect_log 'All lanes passed or were skipped.'
expect_log '::notice::fork pull request: lane state is not recorded; every event runs the full workflow'
expect_no_gh_call 'statuses/'

echo 'case: same-repo false still fails on a failing lane'
run_case 1 'success failure' pass false false
expect_log 'A lane did not pass (result: failure).'
expect_no_gh_call 'statuses/'

echo 'case: contract-only true with same-repo false is still carry-forward'
status_list "[$(full_run_success 100)]"
run_case 0 'skipped skipped' fail true false
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_gh_call 'statuses/'

echo 'case: carry-forward passes on a recorded ci-lanes success without aggregating'
status_list "[$(full_run_success 100)]"
run_case 0 'skipped skipped' fail true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_gh_call "commits/${sha}/statuses?per_page=100"
expect_no_gh_call "POST repos/${repository}/statuses/${sha}"
expect_no_log 'All lanes passed'

echo 'case: carry-forward fails on a recorded ci-lanes failure'
status_list "[$(bot_status 100 failure)]"
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${failure_remedy}. ${manual_closing}"

echo 'case: carry-forward fails on a pending ci-lanes status'
status_list "[$(bot_status 100 pending)]"
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${pending_remedy}. ${manual_closing}"
expect_no_log 're-run the full workflow'

echo 'case: carry-forward fails when no entry carries the ci-lanes context'
status_list '[{"context":"other-lane","state":"success","creator":{"login":"github-actions[bot]","type":"Bot"}}]'
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: carry-forward selects the ci-lanes entry regardless of its position'
status_list "[{\"context\":\"other-lane\",\"state\":\"failure\",\"creator\":{\"login\":\"github-actions[bot]\",\"type\":\"Bot\"}},$(full_run_success 100)]"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: carry-forward fails closed when the status list cannot be read'
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_commits_${sha}_statuses.json"
printf '%s\n' 'gh: Not Found (HTTP 404)' >"$fixtures/GET_repos_melodic-software_ci-workflows_commits_${sha}_statuses.err"
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${absent_remedy}"
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_commits_${sha}_statuses.err"

echo 'case: a forged success by a user account does not satisfy the carry-forward'
status_list "[$(user_status 200 success),$(bot_status 100 failure)]"
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${failure_remedy}"

echo 'case: a bot success newer than a user failure passes'
status_list "[$(full_run_success 200),$(user_status 300 failure)]"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a bot failure newer than a bot success fails'
status_list "[$(bot_status 200 failure),$(full_run_success 100)]"
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${failure_remedy}"

echo 'case: a bot pending newer than a bot success fails'
status_list "[$(writer_status 200 pending 2026-09-05T12:00:20Z 4000),$(full_run_success 100)]"
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}full run https://github.com/${repository}/actions/runs/4000 is still in flight"
expect_no_log 'Carried forward'

echo 'case: an empty status list fails the carry-forward'
status_list '[]'
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: the ci-lanes context present only from a user account fails'
status_list "[$(user_status 100 success)]"
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: a user account impersonating the bot login fails'
status_list '[{"context":"ci-lanes","state":"success","creator":{"login":"github-actions[bot]","type":"User"}}]'
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: an oldest-first status list still selects the newest bot entry'
status_list '[{"id":10,"context":"ci-lanes","state":"success","creator":{"login":"github-actions[bot]","type":"Bot"}},{"id":20,"context":"ci-lanes","state":"failure","creator":{"login":"github-actions[bot]","type":"Bot"}}]'
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${failure_remedy}"

echo 'case: an oldest-first status list still carries a newer bot success forward'
status_list "[$(bot_status 10 failure),$(full_run_success 20)]"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a success written by this workflow is carried after verifying its writer run'
status_list "[$(full_run_success 100)]"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_gh_call "-f url=https://github.com/${repository}/actions/runs/4242 -i"
expect_gh_call "GET repos/${repository}/actions/runs/4100"

echo 'case: a bot success written by another workflow is rejected'
run_of_workflow 5000 888
status_list "[$(writer_status 100 success 2026-09-05T12:00:05Z 5000)]"
run_case 1 'skipped skipped' pass true
expect_log "::warning::the newest ci-lanes success on ${sha} was written by run 5000 of workflow 888, not this workflow (777); ignoring it."
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: yield mode rejects a bot success written by another workflow'
clear_run_fixtures
current_run
workflow_runs '[]'
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log 'not this workflow (777); ignoring it.'
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: a bot success whose target_url names another repository is rejected'
status_list '[{"id":100,"context":"ci-lanes","state":"success","target_url":"https://github.com/someone/else/actions/runs/4100","creator":{"login":"github-actions[bot]","type":"Bot"}}]'
run_case 1 'skipped skipped' pass true
expect_log "::warning::the newest ci-lanes success on ${sha} names no run of ${repository} in its target_url; ignoring it."
expect_no_gh_call 'actions/runs/4100'

echo 'case: a success naming a run of this workflow on another SHA is rejected'
run_of_workflow 5100 777 cafebabecafebabecafebabecafebabecafebabe
status_list "[$(writer_status 100 success 2026-09-05T12:00:05Z 5100)]"
run_case 1 'skipped skipped' pass true
expect_log "::warning::the newest ci-lanes success on ${sha} names run 5100, which ran on cafebabecafebabecafebabecafebabecafebabe; ignoring it."
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: a target_url with text after the run id on a new line is rejected'
status_list "[{\"id\":100,\"context\":\"ci-lanes\",\"state\":\"success\",\"target_url\":\"https://github.com/${repository}/actions/runs/4100\\n\",\"creator\":{\"login\":\"github-actions[bot]\",\"type\":\"Bot\"}}]"
run_case 1 'skipped skipped' pass true
expect_log 'names no run of'
expect_no_gh_call 'actions/runs/4100'

echo 'case: a success whose writer aggregate step failed is rejected'
status_list "[$(full_run_success 100)]"
writer_jobs 4100 failure
run_case 1 'skipped skipped' pass true
expect_log "::warning::the newest ci-lanes success on ${sha} names run 4100, whose step 'Aggregate lane results' of job 'ci-status' did not succeed (failure); ignoring it."
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: a success whose writer step passed while its job failed the contract check is carried'
writer_jobs 4100 success failure
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a success whose writer step is still running is waited for, then fails closed'
clear_run_fixtures
current_run
workflow_runs "[$(run_entry 4100 in_progress 2026-09-05T12:00:00Z)]"
writer_jobs 4100 running
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=30
expect_log "Run 4100 has not finished step 'Aggregate lane results' of job 'ci-status'"
expect_log "(waited 30s of 30s on in-flight run(s): 4100)"
expect_no_log 'Carried forward'

echo 'case: a success whose writer step finishes during the wait is carried'
writer_jobs 4100 running
cp -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4100_jobs.json" \
  "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4100_jobs.1.json"
writer_jobs 4100 success
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=30
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_log 'Waiting 17s for in-flight run(s) 4100'
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4100_jobs.1.json"
clear_run_fixtures
current_run

echo 'case: a bot success with no target_url is rejected'
status_list "[$(bot_status 100 success)]"
run_case 1 'skipped skipped' pass true
expect_log 'names no run of'
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: a writer run that cannot be read fails closed'
status_list "[$(full_run_success 100)]"
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' \
  >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4100.err"
run_case 1 'skipped skipped' pass true
expect_log "::warning::repos/${repository}/actions/runs/4100 returned HTTP 403; the ci-status job needs 'actions: read'"
expect_no_log 'Carried forward'
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4100.err"

echo 'case: an unclassified 403 reports its message and names no scope'
status_list "[$(full_run_success 100)]"
printf '%s\n' 'gh: Forbidden (HTTP 403)' \
  >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4100.err"
run_case 1 'skipped skipped' pass true
expect_log "::warning::repos/${repository}/actions/runs/4100 returned HTTP 403: Forbidden."
expect_no_log 'needs'
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4100.err"

echo 'case: a current run whose workflow cannot be read fails closed'
printf '%s\n' 'gh: Internal Server Error (HTTP 500)' >"$fixtures/${graphql_key}.err"
run_case 1 'skipped skipped' pass true
expect_no_log 'Carried forward'
expect_no_gh_call 'actions/runs/4100'
rm -f -- "$fixtures/${graphql_key}.err"

echo 'case: a contract-only run carrying a success makes one REST call fewer than before'
status_list "[$(full_run_success 100)]"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_calls "$graphql_key" 1
expect_calls "$current_run_key" 0
rest_calls="$(grep -cv '^api -X POST graphql ' "$gh_log" || true)"
if [[ "$rest_calls" -ne 6 ]]; then
  fail_case "expected 6 REST calls (6 at 8b41a59, less 1, plus the status re-read), got ${rest_calls}" "$gh_log"
fi

echo 'case: a GraphQL RATE_LIMITED error on HTTP 200 is reported as a rate limit, waited out, and retried'
printf '{"data":null,"errors":[{"type":"RATE_LIMITED","message":"Throttled."}]}' >"$fixtures/${graphql_key}.1.json"
printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Resource: graphql\r\n' >"$fixtures/${graphql_key}.1.headers"
run_case 0 'skipped skipped' pass true
expect_log '::warning::POST graphql returned HTTP 200 with GraphQL error RATE_LIMITED (rate-limit): Throttled.; x-ratelimit-remaining=absent'
expect_log 'POST graphql is rate limited; waiting 60s, then retrying once.'
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_log "needs 'actions: read'"
expect_calls "$graphql_key" 2

echo 'case: a GraphQL RATE_LIMITED error that outlasts the wait fails the carry closed'
printf '{"data":null,"errors":[{"type":"RATE_LIMITED","message":"Throttled."}]}' >"$fixtures/${graphql_key}.2.json"
printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Resource: graphql\r\n' >"$fixtures/${graphql_key}.2.headers"
run_case 1 'skipped skipped' pass true
expect_log 'POST graphql is still rate limited after the wait; not retrying.'
expect_log '::warning::graphql WorkflowRun 4242 is rate limited (HTTP 200).'
expect_no_log 'Carried forward'
rm -f -- "$fixtures/${graphql_key}".1.* "$fixtures/${graphql_key}".2.*

echo 'case: a GraphQL run read that resolves to another run fails closed'
run_resource 5555 777
run_case 1 'skipped skipped' pass true
expect_log '::warning::run 4242 reported no workflow_id.'
expect_no_log 'Carried forward'

echo 'case: a GraphQL run read that resolves to a non-WorkflowRun fails closed'
run_resource 4242 777 CheckRun
run_case 1 'skipped skipped' pass true
expect_log '::warning::run 4242 reported no workflow_id.'
expect_no_log 'Carried forward'

echo 'case: a GraphQL run read with no run in its data fails closed'
printf '{"data":{"run":null}}' >"$fixtures/${graphql_key}.json"
run_case 1 'skipped skipped' pass true
expect_log '::warning::run 4242 reported no workflow_id.'
expect_no_log 'Carried forward'
current_run

echo 'case: the newest bot entry is selected across pages (failure on a later page)'
clear_status_fixtures
printf '[[%s],[%s]]' "$(full_run_success 10)" "$(bot_status 20 failure)" >"$fixtures/${statuses_key}.pages.json"
run_case 1 'skipped skipped' pass true
expect_log "${fail_prefix}${failure_remedy}"

echo 'case: the newest bot entry is selected across pages (success on a later page)'
printf '[[%s],[%s]]' "$(bot_status 10 failure)" "$(full_run_success 20)" >"$fixtures/${statuses_key}.pages.json"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
rm -f -- "$fixtures/${statuses_key}.pages.json"

echo 'case: the wait holds until the sibling full run finishes, then reads the status'
clear_status_fixtures
clear_run_fixtures
status_list_on_call 1 '[]'
status_list_on_call 2 "[$(full_run_success 100)]"
current_run
workflow_runs_on_call 1 "[${earlier_full_run}]"
workflow_runs_on_call 2 '[]'
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "Waiting 17s for in-flight run(s) 4000 on ${sha} to finish (waited 0s of 60s)."
expect_log "The ci-lanes status on ${sha} settled after 17s."
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_gh_call "-f url=https://github.com/${repository}/actions/runs/4242 -i"
expect_gh_call_before 'actions/workflows/777/runs' "commits/${sha}/statuses"

echo 'case: a pending status behind an in-flight sibling runs to the ceiling and fails'
clear_status_fixtures
clear_run_fixtures
status_list "[$(bot_status 100 pending)]"
current_run
workflow_runs "[${earlier_full_run}]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=30
expect_log '::warning::reached the 30s carry-forward-wait-seconds ceiling with in-flight run(s) 4000'
expect_log "${fail_prefix}${pending_remedy} (waited 30s of 30s on in-flight run(s): 4000)"

echo 'case: the ceiling counts elapsed wall-clock time, not summed sleeps'
clear_status_fixtures
clear_run_fixtures
status_list "[$(bot_status 100 pending)]"
current_run
workflow_runs "[${earlier_full_run}]"
printf '%s\n' 10 >"$fixtures/${workflow_runs_key}.advance"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=30
expect_log "Waiting 17s for in-flight run(s) 4000 on ${sha} to finish (waited 10s of 30s)."
expect_log "${fail_prefix}${pending_remedy} (waited 37s of 30s on in-flight run(s): 4000)"
expect_no_log 'waited 30s of 30s'
rm -f -- "$fixtures/${workflow_runs_key}.advance"

echo 'case: the status read after the wait takes the fresh verdict, not the pre-wait one'
clear_status_fixtures
clear_run_fixtures
status_list_on_call 1 '[]'
status_list_on_call 2 "[$(bot_status 200 failure)]"
current_run
workflow_runs_on_call 1 "[${earlier_full_run}]"
workflow_runs_on_call 2 '[]'
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log 'Waiting 17s for in-flight run(s) 4000'
expect_log "${fail_prefix}${failure_remedy} (waited 17s of 60s on in-flight run(s): 4000)"

echo 'case: a settled status ends the wait even with a sibling still incomplete'
clear_status_fixtures
clear_run_fixtures
status_list "[$(bot_status 100 failure)]"
current_run
workflow_runs "[${earlier_full_run}]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_no_log 'Waiting '
expect_log "${fail_prefix}${failure_remedy}"

echo 'case: the wait ignores this run and completed runs'
clear_status_fixtures
clear_run_fixtures
status_list '[]'
current_run
workflow_runs "[$(run_entry 4242 in_progress "$current_run_created_at"),$(run_entry 3000 completed 2026-09-05T11:59:00Z)]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_gh_call 'actions/workflows/777/runs'
expect_no_log 'Waiting '
expect_no_log 'in-flight run(s):'
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: a 403 on the workflow-runs endpoint warns naming actions: read and still fails'
clear_status_fixtures
clear_run_fixtures
status_list '[]'
current_run
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/${workflow_runs_key}.err"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "::warning::repos/${repository}/actions/workflows/777/runs returned HTTP 403; the ci-status job needs 'actions: read'"
expect_log "${fail_prefix}${absent_remedy}"
expect_no_log 'Waiting '

echo 'case: a listing failure mid-wait re-reads the status rather than using the pre-sleep one'
clear_status_fixtures
clear_run_fixtures
current_run
status_list_on_call 1 '[]'
status_list_on_call 2 "[$(full_run_success 100)]"
status_list_on_call 3 "[$(full_run_success 100)]"
workflow_runs "[${earlier_full_run}]"
printf '%s\n' 2 >"$fixtures/${workflow_runs_key}.fail-on-call"
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "Waiting 17s for in-flight run(s) 4000 on ${sha} to finish (waited 0s of 60s)."
expect_log '::warning::could not read'
expect_no_log 'sending it again'
expect_log "Carried forward: ci-lanes is success on ${sha}"
rm -f -- "$fixtures/${workflow_runs_key}.fail-on-call"

echo 'case: a repeated runs listing sends its etag and a 304 reuses the listing'
clear_status_fixtures
clear_run_fixtures
current_run
status_list_on_call 1 '[]'
status_list_on_call 2 '[]'
status_list "[$(full_run_success 100)]"
workflow_runs "[${earlier_full_run}]"
printf '%s' '"runs-v1"' >"$fixtures/${workflow_runs_key}.etag"
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "Waiting 32s for in-flight run(s) 4000 on ${sha} to finish (waited 17s of 60s)."
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_calls "$workflow_runs_key" 3
if [[ "$(grep -cF -- 'If-None-Match: "runs-v1"' "$gh_log")" != 2 ]]; then
  fail_case "expected 2 conditional listings, got: $(grep -cF -- 'If-None-Match: "runs-v1"' "$gh_log")"
fi

echo 'case: a listing answered with a new etag replaces the remembered one'
clear_status_fixtures
clear_run_fixtures
current_run
status_list '[]'
workflow_runs_on_call 1 "[${earlier_full_run}]"
printf '%s' '"runs-v1"' >"$fixtures/${workflow_runs_key}.1.etag"
workflow_runs "[$(run_entry 4000 completed 2026-09-05T12:00:00Z)]"
printf '%s' '"runs-v2"' >"$fixtures/${workflow_runs_key}.etag"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_gh_call 'If-None-Match: "runs-v1"'
expect_log "${fail_prefix}${absent_remedy} (waited 17s of 60s on in-flight run(s): 4000)"

echo 'case: a 403 on the current-run fetch warns and never reaches the workflow-runs endpoint'
clear_status_fixtures
clear_run_fixtures
status_list '[]'
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/${graphql_key}.err"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "::warning::graphql WorkflowRun 4242 returned HTTP 403; the ci-status job needs 'actions: read'"
expect_no_gh_call 'actions/workflows/'

echo 'case: carry-forward-wait-seconds 0 reads the status once, never waits, and makes no Actions API call'
clear_status_fixtures
clear_run_fixtures
status_list '[]'
current_run
workflow_runs "[${earlier_full_run}]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=0
expect_log "${fail_prefix}${absent_remedy}"
expect_no_gh_call 'actions/'
expect_status_reads 1
expect_no_sleep

echo 'case: carry-forward-wait-seconds 0 carries a recorded success read again after the run listing'
clear_status_fixtures
status_list "[$(full_run_success 100)]"
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=0
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_status_reads 2
if [[ "$(grep -nF "commits/${sha}/statuses" "$gh_log" | tail -n1 | cut -d: -f1)" -le "$(grep -nF 'actions/workflows/777/runs' "$gh_log" | head -n1 | cut -d: -f1)" ]]; then
  fail_case 'expected the last status read after the run listing, got:' "$gh_log"
fi
expect_no_sleep

echo 'case: an empty carry-forward-wait-seconds falls back to the 240-second default'
clear_status_fixtures
clear_run_fixtures
status_list '[]'
current_run
workflow_runs "[${earlier_full_run}]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=
expect_log '::warning::reached the 240s carry-forward-wait-seconds ceiling with in-flight run(s) 4000'
expect_log 'waited 240s of 240s on in-flight run(s): 4000'
if [[ "$(paste -sd' ' "$sleep_log")" != '17 32 47 47 47 47 3' ]]; then
  fail_case "expected sleeps backing off from 15s to the cap, the last cut to the ceiling, got: $(paste -sd' ' "$sleep_log")"
fi
expect_calls "$workflow_runs_key" 8

echo 'case: a negative carry-forward-wait-seconds is rejected before any API call'
clear_run_fixtures
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=-5
expect_log '::error::carry-forward-wait-seconds must be a non-negative integer number of seconds, got: -5'
expect_no_gh_calls_at_all

echo 'case: a non-numeric carry-forward-wait-seconds is rejected before any API call'
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=soon
expect_log '::error::carry-forward-wait-seconds must be a non-negative integer number of seconds, got: soon'
expect_no_gh_calls_at_all

echo 'case: a same-second sibling with a HIGHER run id is waited on until its status appears'
clear_status_fixtures
clear_run_fixtures
current_run
status_list_on_call 1 '[]'
status_list_on_call 2 '[]'
status_list_on_call 3 "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 5000 in_progress "$current_run_created_at")]"
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "Waiting 17s for in-flight run(s) 5000 on ${sha} to finish (waited 0s of 60s)."
expect_log "Waiting 32s for in-flight run(s) 5000 on ${sha} to finish (waited 17s of 60s)."
expect_log "The ci-lanes status on ${sha} settled after 49s."
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_gh_call_before 'actions/workflows/777/runs' "commits/${sha}/statuses"

echo 'case: no sibling in flight and no status fails immediately without waiting'
clear_status_fixtures
clear_run_fixtures
current_run
status_list '[]'
workflow_runs "[$(run_entry 3000 completed 2026-09-05T11:59:00Z)]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "${fail_prefix}${absent_remedy}"
expect_no_log 'Waiting '
expect_no_log 'waited '

echo 'case: two contract-only siblings with no full run wait to the ceiling and fail closed'
clear_status_fixtures
clear_run_fixtures
current_run
status_list '[]'
workflow_runs "[$(run_entry 4100 in_progress "$current_run_created_at"),$(run_entry 4300 in_progress "$current_run_created_at")]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=30
expect_log "Waiting 17s for in-flight run(s) 4100 4300 on ${sha} to finish (waited 0s of 30s)."
expect_log '::warning::reached the 30s carry-forward-wait-seconds ceiling with in-flight run(s) 4100 4300'
expect_log "${fail_prefix}${absent_remedy} (waited 30s of 30s on in-flight run(s): 4100 4300)"

echo 'case: an error status is settled and fails at once rather than waiting to the ceiling'
clear_status_fixtures
clear_run_fixtures
current_run
status_list "[$(bot_status 100 error)]"
workflow_runs "[${earlier_full_run}]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_no_log 'Waiting '
expect_log "${fail_prefix}the lanes verdict is error; fix the failing lane"

stale_failure="$(writer_status 100 failure 2026-09-05T12:00:10Z 4000)"
writer_rerun="$(attempt_entry 4000 in_progress 2026-09-05T11:59:00Z 2 2026-09-05T12:00:20Z)"

echo 'case: a stale failure waits for the in-flight re-run of its writer and carries its success'
clear_status_fixtures
clear_run_fixtures
current_run
status_list_on_call 1 "[${stale_failure}]"
status_list_on_call 2 "[$(writer_status 200 success 2026-09-05T12:04:00Z 4000),${stale_failure}]"
workflow_runs_on_call 1 "[${writer_rerun}]"
workflow_runs_on_call 2 '[]'
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "Waiting 17s for in-flight run(s) 4000 on ${sha} to finish (waited 0s of 60s)."
expect_log "The ci-lanes status on ${sha} settled after 17s."
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a writer re-run that outlasts the ceiling fails closed naming it'
clear_status_fixtures
clear_run_fixtures
current_run
status_list "[${stale_failure}]"
workflow_runs "[${writer_rerun}]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=30
expect_log '::warning::reached the 30s carry-forward-wait-seconds ceiling with in-flight run(s) 4000'
expect_log "${fail_prefix}${writer_failure_remedy} (waited 30s of 30s on in-flight run(s): 4000). ${manual_closing}"

echo 'case: the writer attempt that recorded the failure is not waited on'
clear_status_fixtures
clear_run_fixtures
current_run
status_list "[${stale_failure}]"
workflow_runs "[$(attempt_entry 4000 in_progress 2026-09-05T11:59:00Z 1 2026-09-05T11:59:00Z)]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_no_log 'Waiting '
expect_log "${fail_prefix}${writer_failure_remedy}"

echo 'case: two contract-only siblings on a failed SHA do not wait on each other'
clear_status_fixtures
clear_run_fixtures
current_run
status_list "[${stale_failure}]"
workflow_runs "[$(attempt_entry 4100 in_progress "$current_run_created_at" 1 "$current_run_created_at"),$(attempt_entry 4300 in_progress 2026-09-05T12:00:00Z 2 2026-09-05T12:01:00Z)]"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_no_log 'Waiting '
expect_log "${fail_prefix}${writer_failure_remedy}. ${manual_closing}"

echo 'case: a missing status still fails after the re-run ends without recording one'
clear_status_fixtures
clear_run_fixtures
current_run
status_list '[]'
workflow_runs_on_call 1 "[${writer_rerun}]"
workflow_runs_on_call 2 '[]'
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "Waiting 17s for in-flight run(s) 4000 on ${sha} to finish (waited 0s of 60s)."
expect_log "${fail_prefix}${absent_remedy} (waited 17s of 60s on in-flight run(s): 4000)."
expect_no_log 'Carried forward'

echo 'case: the failure message names the writer and the re-run-this-run remedy for a later success'
clear_status_fixtures
clear_run_fixtures
current_run
status_list "[${stale_failure}]"
workflow_runs '[]'
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "${fail_prefix}${writer_failure_remedy}. ${manual_closing}"

echo 'case: with rerun-contract-only-siblings the closing says the full run re-runs this run'
clear_status_fixtures
clear_run_fixtures
status_list "[$(writer_status 200 pending 2026-09-05T12:00:20Z 4000)]"
run_case 1 'skipped skipped' pass true true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "${fail_prefix}full run https://github.com/${repository}/actions/runs/4000 is still in flight, and its own ci-status check supersedes this one when it finishes. Re-run that run only if it was cancelled. ${automatic_closing}"
expect_no_log "$manual_closing"
expect_no_log 're-run the full workflow'
expect_no_gh_call 'rerun-failed-jobs'
expect_no_gh_call 'actions/'

echo 'case: a settled success ends the wait even with a sibling in flight'
clear_status_fixtures
clear_run_fixtures
current_run
status_list "[$(full_run_success 100)]"
workflow_runs "[${earlier_full_run}]"
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_no_log 'Waiting '
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a status read failure inside the wait fails closed and surfaces the cause'
clear_status_fixtures
clear_run_fixtures
current_run
workflow_runs "[${earlier_full_run}]"
printf '%s\n' 'gh: Not Found (HTTP 404)' >"$fixtures/${statuses_key}.err"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "::warning::could not read repos/${repository}/commits/${sha}/statuses (HTTP 404)"
expect_log "${fail_prefix}${absent_remedy}"
expect_log 'gh: Not Found (HTTP 404)'
rm -f -- "$fixtures/${statuses_key}.err"

echo 'case: a status read failing on one poll re-reads and carries the fresh success forward'
clear_status_fixtures
clear_run_fixtures
current_run
status_list_on_call 1 '[]'
status_list_on_call 3 "[$(full_run_success 100)]"
status_list_on_call 4 "[$(full_run_success 100)]"
workflow_runs "[${earlier_full_run}]"
printf '%s\n' 2 >"$fixtures/${statuses_key}.fail-on-call"
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "Waiting 17s for in-flight run(s) 4000 on ${sha} to finish (waited 0s of 60s)."
expect_log "::warning::could not read repos/${repository}/commits/${sha}/statuses"
expect_no_log 'sending it again'
expect_log "Carried forward: ci-lanes is success on ${sha}"
rm -f -- "$fixtures/${statuses_key}.fail-on-call"

echo 'case: a status read failing on a later poll names every sibling in the wait note'
clear_status_fixtures
clear_run_fixtures
current_run
status_list '[]'
workflow_runs_on_call 1 "[${earlier_full_run}]"
workflow_runs_on_call 2 "[${earlier_full_run},$(run_entry 4700 in_progress "$current_run_created_at")]"
printf '%s\n' 2-4 >"$fixtures/${statuses_key}.fail-on-call"
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "${fail_prefix}${absent_remedy} (waited 17s of 60s on in-flight run(s): 4000 4700)"
rm -f -- "$fixtures/${statuses_key}.fail-on-call"

echo 'case: a sibling that finishes without writing a status fails on the emptied wait set'
clear_status_fixtures
clear_run_fixtures
current_run
status_list '[]'
workflow_runs_on_call 1 "[${earlier_full_run}]"
workflow_runs_on_call 2 '[]'
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "Waiting 17s for in-flight run(s) 4000 on ${sha} to finish (waited 0s of 60s)."
expect_log "No run on ${sha} is still in flight after 17s; using the ci-lanes status."
expect_log "${fail_prefix}${absent_remedy} (waited 17s of 60s on in-flight run(s): 4000)"

echo 'case: a malformed statuses body fails the read rather than reading as an empty state'
clear_status_fixtures
clear_run_fixtures
current_run
status_list "[$(full_run_success 100)"
workflow_runs '[]'
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "::warning::could not read repos/${repository}/commits/${sha}/statuses"
expect_log "${fail_prefix}${absent_remedy}"
expect_no_log 'Waiting '

clear_status_fixtures

status_write_key="POST_repos_melodic-software_ci-workflows_statuses_${sha}"

echo 'case: record-pending marks ci-lanes pending on a same-repository pull request and stops'
run_case 0 '' pass false true RECORD_PENDING=true
expect_status_payload '"state": "pending"'
expect_status_payload '"context": "ci-lanes"'
expect_status_payload "\"target_url\": \"https://github.com/${repository}/actions/runs/4242\""
expect_log "Recorded ci-lanes=pending on ${sha}"
expect_no_log 'results is required'
expect_no_gh_call 'actions/'
expect_no_gh_call "commits/${sha}/statuses"

echo 'case: record-pending writes on a pull_request_target event too'
run_case 0 '' pass false true RECORD_PENDING=true GITHUB_EVENT_NAME=pull_request_target
expect_status_payload '"state": "pending"'

echo 'case: record-pending on a contract-only event writes nothing and passes'
run_case 0 '' pass true true RECORD_PENDING=true
expect_log '::notice::contract-only event: ci-lanes is not marked pending'
expect_no_gh_calls_at_all

echo 'case: record-pending on a fork pull request writes nothing and passes'
run_case 0 '' pass false false RECORD_PENDING=true
expect_log '::notice::fork pull request: ci-lanes is not marked pending'
expect_no_gh_calls_at_all

echo 'case: record-pending on a push writes nothing and passes'
run_case 0 '' pass '' true RECORD_PENDING=true GITHUB_EVENT_NAME=push
expect_log '::notice::push event: ci-lanes is not marked pending'
expect_no_gh_calls_at_all

echo 'case: record-pending fails the run when the write is refused after retries'
printf '%s\n' 99 >"$fixtures/${status_write_key}.fail-times"
run_case 1 '' pass false true RECORD_PENDING=true
expect_log "::error::could not record ci-lanes on ${sha} (500); the calling job needs statuses: write"
rm -f -- "$fixtures/${status_write_key}.fail-times"

echo 'case: an unrecognized record-pending value is rejected'
run_case 1 '' pass false true RECORD_PENDING=yes
expect_log "::error::record-pending must be 'true' or 'false', got: yes"
expect_no_gh_calls_at_all

completed_run() {
  printf '{"id":%s,"status":"completed","conclusion":"%s"}' "$1" "$2"
}

jobs_for() {
  local id="$1" jobs="" conclusion
  shift
  for conclusion in "$@"; do
    jobs="${jobs}${jobs:+,}{\"name\":\"job\",\"conclusion\":\"${conclusion}\"}"
  done
  printf '{"jobs":[%s]}' "$jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_${id}_jobs.json"
}

clear_rerun_fixtures() {
  rm -f -- "$fixtures"/GET_repos_melodic-software_ci-workflows_actions_runs_*_jobs.* \
    "$fixtures"/POST_repos_melodic-software_ci-workflows_actions_runs_*
}

echo 'case: a full-mode success re-runs a failed contract-only sibling whose alias failed too, given alias-jobs'
clear_run_fixtures
clear_rerun_fixtures
current_run
workflow_runs "[$(completed_run 5000 failure)]"
printf '%s' '{"jobs":[{"name":"ci-status","conclusion":"failure"},{"name":"lint","conclusion":"skipped"},{"name":"old-gate","conclusion":"failure"}]}' >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5000_jobs.json"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true ALIAS_JOBS='old-gate'
expect_gh_call "POST repos/${repository}/actions/runs/5000/rerun-failed-jobs"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_no_gh_call 'actions/runs/5000/rerun-failed-jobs'

clear_run_fixtures
clear_rerun_fixtures
current_run
workflow_runs "[$(completed_run 5000 failure),$(completed_run 5100 failure),$(completed_run 5200 success),$(run_entry 5300 in_progress 2026-09-05T12:00:40Z),$(completed_run 5400 cancelled),$(completed_run 5500 failure),$(completed_run 4242 failure)]"
jobs_for 5000 failure skipped skipped
jobs_for 5100 success failure failure
jobs_for 5500 failure
jobs_for 4242 failure skipped skipped

echo 'case: a full-mode success re-runs only the failed contract-only siblings'
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "Recorded ci-lanes=success on ${sha}."
expect_gh_call "POST repos/${repository}/actions/runs/5000/rerun-failed-jobs"
expect_log "Re-running failed contract-only run 5000 on ${sha}."
expect_log "Re-ran 1 failed contract-only run(s) on ${sha}."
for not_rerun in 5100 5500 4242; do
  expect_no_gh_call "actions/runs/${not_rerun}/rerun-failed-jobs"
done
for not_fetched in 5200 5300 5400 4242; do
  expect_no_gh_call "actions/runs/${not_fetched}/jobs"
done
expect_gh_call_before "POST repos/${repository}/statuses/${sha}" 'rerun-failed-jobs'

echo 'case: a full-mode failure re-runs nothing'
run_case 1 'success failure' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_status_payload '"state": "failure"'
expect_no_gh_call 'actions/'

echo 'case: rerun-contract-only-siblings off by default makes no Actions call'
run_case 0 'success success' pass false true
expect_no_gh_call 'actions/'

echo 'case: a fork run re-runs nothing'
run_case 0 'success success' pass false false RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_no_gh_call 'actions/'

echo 'case: a refused re-run warns naming actions: write and moves to the next sibling'
jobs_for 5600 failure skipped
workflow_runs "[$(completed_run 5000 failure),$(completed_run 5600 failure)]"
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/POST_repos_melodic-software_ci-workflows_actions_runs_5000_rerun-failed-jobs.err"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "::warning::re-running run 5000 returned HTTP 403; rerun-contract-only-siblings needs 'actions: write' on the ci-status job."
expect_gh_call "POST repos/${repository}/actions/runs/5600/rerun-failed-jobs"
expect_log "Re-ran 1 failed contract-only run(s) on ${sha}."
rm -f -- "$fixtures/POST_repos_melodic-software_ci-workflows_actions_runs_5000_rerun-failed-jobs.err"

echo 'case: a re-run request that fails with a 5xx is sent once'
printf '%s\n' 1 >"$fixtures/POST_repos_melodic-software_ci-workflows_actions_runs_5000_rerun-failed-jobs.fail-times"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_calls POST_repos_melodic-software_ci-workflows_actions_runs_5000_rerun-failed-jobs 1
expect_no_log 'rerun-failed-jobs failed (HTTP 500); sending it again'
expect_gh_call "POST repos/${repository}/actions/runs/5600/rerun-failed-jobs"
rm -f -- "$fixtures/POST_repos_melodic-software_ci-workflows_actions_runs_5000_rerun-failed-jobs.fail-times"

echo 'case: a jobs read failure skips that sibling and still passes'
printf '%s\n' 'gh: Internal Server Error (HTTP 500)' >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5000_jobs.err"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "::warning::could not read repos/${repository}/actions/runs/5000/jobs (HTTP 500). Not re-running run 5000."
expect_no_gh_call 'actions/runs/5000/rerun-failed-jobs'
expect_gh_call "POST repos/${repository}/actions/runs/5600/rerun-failed-jobs"
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5000_jobs.err"

echo 'case: a 403 listing the runs warns naming actions: write and still passes'
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/${workflow_runs_key}.err"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "::warning::repos/${repository}/actions/workflows/777/runs returned HTTP 403; the ci-status job needs 'actions: write'. Not re-running failed contract-only runs."
expect_no_gh_call 'rerun-failed-jobs'

echo 'case: a malformed run list re-runs nothing and still passes'
rm -f -- "$fixtures/${workflow_runs_key}.err"
printf '%s' '{"workflow_runs":[' >"$fixtures/${workflow_runs_key}.json"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "Recorded ci-lanes=success on ${sha}."
expect_no_gh_call 'rerun-failed-jobs'

rm -f -- "$fixtures/${workflow_runs_key}.json"
clear_rerun_fixtures
completed_run_at() {
  printf '{"id":%s,"status":"completed","conclusion":"failure","created_at":"%s"}' "$1" "$2"
}
workflow_runs "[$(completed_run_at 5700 2026-09-05T11:58:59Z),$(completed_run_at 5800 2026-09-05T11:59:30Z),$(completed_run_at 5900 2026-09-05T12:00:30Z)]"
for id in 5700 5800 5900; do
  jobs_for "$id" failure skipped
done

echo 'case: after a failed contract read a sibling created before it is not re-run'
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true RERUN_CREATED_AFTER=2026-09-05T12:00:00Z
expect_no_gh_call 'actions/runs/5700/rerun-failed-jobs'
expect_no_gh_call 'actions/runs/5700/jobs'
expect_log "Not re-running run(s) 5700 on ${sha}: started before this run's failed contract read at 2026-09-05T12:00:00Z, so they would fail it again."
expect_gh_call "POST repos/${repository}/actions/runs/5800/rerun-failed-jobs"

echo 'case: after a failed contract read a sibling created after it is re-run'
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true RERUN_CREATED_AFTER=2026-09-05T12:00:00Z
expect_gh_call "POST repos/${repository}/actions/runs/5900/rerun-failed-jobs"
expect_log "Re-ran 2 failed contract-only run(s) on ${sha}."

echo 'case: after a failed contract read a sibling created before it but re-run after it is re-run'
workflow_runs "[{\"id\":5700,\"status\":\"completed\",\"conclusion\":\"failure\",\"created_at\":\"2026-09-05T11:58:59Z\",\"run_started_at\":\"2026-09-05T12:00:30Z\"}]"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true RERUN_CREATED_AFTER=2026-09-05T12:00:00Z
expect_gh_call "POST repos/${repository}/actions/runs/5700/rerun-failed-jobs"
expect_no_log 'Not re-running run(s)'
workflow_runs "[$(completed_run_at 5700 2026-09-05T11:58:59Z),$(completed_run_at 5800 2026-09-05T11:59:30Z),$(completed_run_at 5900 2026-09-05T12:00:30Z)]"

echo 'case: with no rerun-created-after every candidate is re-run'
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true
for id in 5700 5800 5900; do
  expect_gh_call "POST repos/${repository}/actions/runs/${id}/rerun-failed-jobs"
done
expect_no_log 'Not re-running run(s)'

echo 'case: a malformed rerun-created-after warns and re-runs every candidate'
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true RERUN_CREATED_AFTER=yesterday
expect_log '::warning::rerun-created-after must be YYYY-MM-DDTHH:MM:SSZ, got: yesterday; re-running every failed contract-only run.'
for id in 5700 5800 5900; do
  expect_gh_call "POST repos/${repository}/actions/runs/${id}/rerun-failed-jobs"
done

echo 'case: a well-shaped but impossible rerun-created-after re-runs every candidate'
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true RERUN_CREATED_AFTER=2026-13-45T12:00:00Z
expect_log "Re-ran 3 failed contract-only run(s) on ${sha}."
clear_rerun_fixtures

echo 'case: an unrecognized rerun-contract-only-siblings value is rejected'
run_case 1 'success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=on
expect_log "::error::rerun-contract-only-siblings must be 'true' or 'false', got: on"
expect_no_gh_calls_at_all

clear_run_fixtures
clear_rerun_fixtures

echo 'case: a malformed repository is rejected before any API call'
run_case 1 'success' pass false true REPOSITORY='melodic-software/ci-workflows/../other'
expect_log '::error::repository must be OWNER/REPO'
expect_no_gh_calls_at_all

echo 'case: a malformed sha is rejected before any API call'
run_case 1 'success' pass false true SHA='HEAD'
expect_log '::error::sha must be a full 40-character lowercase commit SHA'
expect_no_gh_calls_at_all

echo 'case: a status-context carrying a space is accepted and used verbatim'
run_case 0 'success success' pass false true STATUS_CONTEXT='CI Lanes'
expect_log 'Recorded CI Lanes=success'
expect_status_payload '"context": "CI Lanes"'

jobs_raw() {
  printf '{"jobs":%s}' "$2" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_${1}_jobs.json"
}

full_run_jobs='[{"name":"changes","conclusion":null}]'
contract_only_jobs='[{"name":"lint","conclusion":"skipped"},{"name":"test","conclusion":"skipped"},{"name":"ci-status","conclusion":null}]'
superseded_prefix="::error::superseded by full run https://github.com/${repository}/actions/runs/4000 in flight on ${sha}: its own ci-status check run is newer than this one and decides the merge gate. "
superseded_manual="Once ci-lanes on ${sha} is success, re-run this run."
superseded_automatic='It re-runs this run once it records ci-lanes=success; re-run this run yourself only if it stays red after that.'

reset_yield_fixtures() {
  clear_status_fixtures
  clear_run_fixtures
  clear_rerun_fixtures
  current_run
  install_step_fixtures
}

echo 'case: yield fails at once, superseded, when a full run is in flight over an older success'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[${earlier_full_run}]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "${superseded_prefix}${superseded_manual}"
expect_no_log 'Carried forward'
expect_gh_call_before 'actions/workflows/777/runs' "commits/${sha}/statuses"
expect_status_reads 1
expect_no_sleep

echo 'case: yield is superseded by a queued full run over an older success'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 4000 queued 2026-09-05T12:00:00Z)]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "${superseded_prefix}${superseded_manual}"

echo 'case: yield counts an in-flight run with no jobs listed yet as a full run'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[${earlier_full_run}]"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "${superseded_prefix}${superseded_manual}"

echo 'case: yield counts an in-flight run whose jobs cannot be read as a full run'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[${earlier_full_run}]"
printf '%s\n' 'gh: Internal Server Error (HTTP 500)' >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4000_jobs.err"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "${superseded_prefix}${superseded_manual}"
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4000_jobs.err"

echo 'case: yield ignores an in-flight contract-only sibling and carries a recorded success'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z),$(run_entry 4242 in_progress 2026-09-05T12:00:30Z)]"
jobs_raw 4300 "$contract_only_jobs"
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_sleep

contract_only_jobs_with_alias='[{"name":"lint","conclusion":"skipped"},{"name":"test","conclusion":"skipped"},{"name":"ci-status","conclusion":null},{"name":"old-gate","conclusion":null}]'
echo 'case: yield ignores a contract-only sibling whose alias job is listed, given alias-jobs'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z),$(run_entry 4242 in_progress 2026-09-05T12:00:30Z)]"
jobs_raw 4300 "$contract_only_jobs_with_alias"
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true ALIAS_JOBS='old-gate'
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: yield ignores a contract-only sibling whose listed extra job name holds a space'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z),$(run_entry 4242 in_progress 2026-09-05T12:00:30Z)]"
jobs_raw 4300 '[{"name":"lint","conclusion":"skipped"},{"name":"test","conclusion":"skipped"},{"name":"ci-status","conclusion":null},{"name":"Prove Formatting","conclusion":"success"}]'
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true ALIAS_JOBS=$'old-gate\n  Prove Formatting\n'
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a success written under the gate job'"'"'s old name is carried, given alias-jobs'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
printf '{"jobs":[{"name":"lint","status":"completed","conclusion":"success","steps":[]},%s]}' "$(writer_gate_job success | sed 's/"name":"ci-status"/"name":"old-gate"/')" \
  >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4100_jobs.json"
run_case 0 'skipped skipped' pass true true ALIAS_JOBS='old-gate'
expect_log "Carried forward: ci-lanes is success on ${sha}"
run_case 1 'skipped skipped' pass true true
expect_no_log "Carried forward: ci-lanes is success on ${sha}"
install_step_fixtures

echo 'case: yield reads a pre-rename contract-only sibling, gated under the alias name, as contract-only'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z),$(run_entry 4242 in_progress 2026-09-05T12:00:30Z)]"
jobs_raw 4300 '[{"name":"lint","conclusion":"skipped"},{"name":"test","conclusion":"skipped"},{"name":"old-gate","conclusion":null}]'
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true ALIAS_JOBS='old-gate'
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: without alias-jobs the same sibling counts as a full run in flight'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z),$(run_entry 4242 in_progress 2026-09-05T12:00:30Z)]"
jobs_raw 4300 "$contract_only_jobs_with_alias"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log '::error::superseded by full run https://github.com/melodic-software/ci-workflows/actions/runs/4300'

echo 'case: yield is superseded by a full run whose lanes skipped before its gate exists'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[${earlier_full_run}]"
jobs_raw 4000 '[{"name":"changes","conclusion":"success"},{"name":"lint","conclusion":"skipped"},{"name":"test","conclusion":"skipped"}]'
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "${superseded_prefix}${superseded_manual}"

echo 'case: yield counts a sibling with more jobs than one page lists as a full run'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z)]"
printf '{"total_count":150,"jobs":%s}' "$contract_only_jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4300_jobs.json"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log '::error::superseded by full run https://github.com/melodic-software/ci-workflows/actions/runs/4300'

echo 'case: yield counts every sibling as a full run when its own jobs cannot be read'
reset_yield_fixtures
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4242_jobs.json"
printf '%s\n' 'gh: Internal Server Error (HTTP 500)' >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4242_jobs.err"
status_list '[]'
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z)]"
jobs_raw 4300 "$contract_only_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log '::error::superseded by full run https://github.com/melodic-software/ci-workflows/actions/runs/4300'
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4242_jobs.err"

echo 'case: yield with only a contract-only sibling in flight fails on an absent status without waiting'
reset_yield_fixtures
status_list '[]'
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z)]"
jobs_raw 4300 "$contract_only_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "${fail_prefix}${absent_remedy}"
expect_no_log 'superseded'
expect_no_sleep

echo 'case: yield ignores the in-flight full run whose attempt wrote the success'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "[$(attempt_entry 4000 in_progress 2026-09-05T12:00:00Z 1 2026-09-05T12:00:00Z)]"
writer_jobs 4000 success
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: yield is superseded by a re-run of the writer that started after its success'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "[$(attempt_entry 4000 in_progress 2026-09-05T12:00:00Z 2 2026-09-05T12:10:00Z)]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "${superseded_prefix}${superseded_manual}"

echo 'case: yield is superseded by the in-flight writer of a pending marker'
reset_yield_fixtures
status_list "[$(writer_status 100 pending 2026-09-05T12:00:10Z 4000)]"
workflow_runs "[$(attempt_entry 4000 in_progress 2026-09-05T12:00:00Z 1 2026-09-05T12:00:00Z)]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "${superseded_prefix}${superseded_automatic}"

writer_jobs_key='GET_repos_melodic-software_ci-workflows_actions_runs_4000_jobs'
writer_running_then_success() {
  writer_jobs 4000 running
  mv -- "$fixtures/${writer_jobs_key}.json" "$fixtures/${writer_jobs_key}.1.json"
  cp -- "$fixtures/${writer_jobs_key}.1.json" "$fixtures/${writer_jobs_key}.2.json"
  writer_jobs 4000 success
}
late_writer_runs="[$(attempt_entry 4000 in_progress 2026-09-05T12:00:00Z 1 2026-09-05T12:00:00Z)]"
echo 'case: yield carries a success whose writer step is still finishing once that step succeeds'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "$late_writer_runs"
writer_running_then_success
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "Run 4000 recorded ci-lanes=success on ${sha} and its step is still finishing; waiting 5s (waited 0s of 30s)."
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_log 'superseded'
expect_status_reads 2

echo 'case: a yield wait reads the jobs of a contract-only sibling once across its polls'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "[$(attempt_entry 4000 in_progress 2026-09-05T12:00:00Z 1 2026-09-05T12:00:00Z),$(attempt_entry 4300 in_progress 2026-09-05T12:00:20Z 1 2026-09-05T12:00:20Z)]"
writer_running_then_success
jobs_raw 4300 "$contract_only_jobs"
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_status_reads 2
expect_calls GET_repos_melodic-software_ci-workflows_actions_runs_4300_jobs 1

echo 'case: yield fails superseded when the writer step is still running at the ceiling'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "$late_writer_runs"
writer_jobs 4000 running
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "::warning::the step of run 4000 that recorded ci-lanes=success on ${sha} was still running after 30s."
expect_log "${superseded_prefix}${superseded_automatic}"
expect_no_log 'Carried forward'
if [[ "$(awk '{ total += $1 } END { print total + 0 }' "$sleep_log")" -ne 30 ]]; then
  fail_case "expected the writer wait to sleep 30s in total, got: $(paste -sd' ' "$sleep_log")"
fi

held_run="$(attempt_entry 4000 in_progress 2026-09-05T12:00:00Z 1 2026-09-05T12:00:00Z)"
held_run_done="$(attempt_entry 4000 completed 2026-09-05T12:00:00Z 1 2026-09-05T12:00:00Z)"

echo 'case: yield-wait-seconds holds for the full run, then carries its success'
reset_yield_fixtures
status_list_on_call 1 "[$(full_run_success 100)]"
status_list_on_call 2 "[$(full_run_success 100)]"
status_list "[$(writer_status 200 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs_on_call 1 "[${held_run}]"
workflow_runs_on_call 2 "[${held_run}]"
workflow_runs "[${held_run_done}]"
jobs_raw 4000 "$full_run_jobs"
run_of_workflow 4000 777
writer_jobs 4000 success
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log "Holding 32s for full run(s) 4000 in flight on ${sha} (720s left of 720s)."
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_log 'superseded'
if [[ "$(paste -sd' ' "$sleep_log")" != '32 47' ]]; then
  fail_case "expected a 32s hold, then a 47s one, got: $(paste -sd' ' "$sleep_log")"
fi

echo 'case: yield-wait-seconds goes red on the failure the full run records over an older success'
reset_yield_fixtures
status_list_on_call 1 "[$(full_run_success 100)]"
status_list "[$(writer_status 200 failure 2026-09-05T12:05:00Z 4000),$(full_run_success 100)]"
workflow_runs_on_call 1 "[${held_run}]"
workflow_runs "[${held_run_done}]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log "Holding 32s for full run(s) 4000"
expect_log "${fail_prefix}${writer_failure_remedy}"
expect_no_log 'Carried forward'
expect_no_log 'superseded'

echo 'case: yield-wait-seconds fails superseded at the ceiling, never past it'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[${earlier_full_run}]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=45
expect_log "${superseded_prefix}${superseded_manual}"
expect_no_log 'Carried forward'
if [[ "$(paste -sd' ' "$sleep_log")" != '32 13' ]]; then
  fail_case "expected holds of 32 and 13 seconds, got: $(paste -sd' ' "$sleep_log")"
fi

echo 'case: a hold whose full run was cancelled does not carry the older success'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T11:00:00Z 4100)]"
workflow_runs_on_call 1 "[${held_run}]"
workflow_runs "[{\"id\":4000,\"status\":\"completed\",\"conclusion\":\"cancelled\",\"run_attempt\":1,\"run_started_at\":\"2026-09-05T12:00:00Z\"}]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log '::error::the full run(s) this run held for ended without recording ci-lanes'
expect_no_log 'Carried forward'

echo 'case: a hold does not carry a success created before the held run started'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T11:00:00Z 4000)]"
workflow_runs_on_call 1 "[${held_run}]"
run_of_workflow 4000 777
writer_jobs 4000 success
workflow_runs "[{\"id\":4000,\"status\":\"completed\",\"conclusion\":\"cancelled\",\"run_attempt\":2,\"run_started_at\":\"2026-09-05T12:00:00Z\"}]"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log '::error::the full run(s) this run held for ended without recording ci-lanes'
expect_no_log 'Carried forward'

echo 'case: a hold over a run with no start time carries nothing'
reset_yield_fixtures
status_list_on_call 1 "[$(full_run_success 100)]"
status_list "[$(writer_status 200 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs_on_call 1 "[${earlier_full_run}]"
workflow_runs "[$(completed_run 4000 success)]"
jobs_raw 4000 "$full_run_jobs"
run_of_workflow 4000 777
writer_jobs 4000 success
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log '::error::the full run(s) this run held for ended without recording ci-lanes'

echo 'case: a hold carries a success a newer run recorded after a cancelled one'
reset_yield_fixtures
status_list_on_call 1 "[$(full_run_success 100)]"
status_list "[$(writer_status 200 success 2026-09-05T12:09:00Z 4200)]"
workflow_runs_on_call 1 "[${held_run}]"
workflow_runs "[{\"id\":4000,\"status\":\"completed\",\"conclusion\":\"cancelled\",\"run_attempt\":1,\"run_started_at\":\"2026-09-05T12:00:00Z\"},$(attempt_entry 4200 completed 2026-09-05T12:01:00Z 1 2026-09-05T12:01:00Z)]"
jobs_raw 4000 "$full_run_jobs"
run_of_workflow 4200 777
writer_jobs 4200 success
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a hold for a run that turns out contract-only carries the older success'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T11:00:00Z 4100)]"
workflow_runs_on_call 1 "[${held_run}]"
workflow_runs "[${held_run_done}]"
printf '{"jobs":%s}' "$full_run_jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4000_jobs.1.json"
jobs_raw 4000 "$contract_only_jobs"
run_of_workflow 4100 777
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_log 'held for ended'

echo 'case: a failure recorded before any hold goes red at once'
reset_yield_fixtures
status_list "[$(writer_status 200 failure 2026-09-05T12:05:00Z 4000)]"
workflow_runs "[${held_run}]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log "${fail_prefix}${writer_failure_remedy}"
expect_no_sleep

for ended_status in '[]' "[$(writer_status 200 pending 2026-09-05T12:00:30Z 4000)]"; do
  echo 'case: a hold ending on no status or pending goes red'
  reset_yield_fixtures
  status_list "$ended_status"
  workflow_runs_on_call 1 "[${held_run}]"
  workflow_runs "[${held_run_done}]"
  jobs_raw 4000 "$full_run_jobs"
  run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
  expect_log "$fail_prefix"
  expect_no_log 'Carried forward'
done

echo 'case: a full run starting during a hold is held for too'
reset_yield_fixtures
status_list_on_call 1 "[$(full_run_success 100)]"
status_list_on_call 2 "[$(full_run_success 100)]"
status_list "[$(writer_status 200 success 2026-09-05T12:09:00Z 4200)]"
workflow_runs_on_call 1 "[${held_run}]"
workflow_runs_on_call 2 "[${held_run_done}]"
workflow_runs_on_call 3 "[${held_run_done},$(attempt_entry 4200 in_progress 2026-09-05T12:01:00Z 1 2026-09-05T12:01:00Z)]"
workflow_runs "[${held_run_done},$(attempt_entry 4200 completed 2026-09-05T12:01:00Z 1 2026-09-05T12:01:00Z)]"
jobs_raw 4000 "$full_run_jobs"
jobs_raw 4200 "$full_run_jobs"
run_of_workflow 4200 777
writer_jobs 4200 success
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log 'Holding 32s for full run(s) 4000'
expect_log 'Holding 47s for full run(s) 4200'
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a hold on two full runs lasts until both complete'
reset_yield_fixtures
status_list "[]"
other_run="$(attempt_entry 4200 in_progress 2026-09-05T12:01:00Z 1 2026-09-05T12:01:00Z)"
workflow_runs_on_call 1 "[${held_run},${other_run}]"
workflow_runs_on_call 2 "[${held_run_done},${other_run}]"
workflow_runs "[${held_run_done},$(attempt_entry 4200 completed 2026-09-05T12:01:00Z 1 2026-09-05T12:01:00Z)]"
jobs_raw 4000 "$full_run_jobs"
jobs_raw 4200 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log 'Holding 32s for full run(s) 4000 4200'
if [[ "$(paste -sd' ' "$sleep_log")" != '32 47' ]]; then
  fail_case "expected a 32s hold, then a 47s one, got: $(paste -sd' ' "$sleep_log")"
fi

echo 'case: a hold ends when the full run records its verdict and is still in flight'
reset_yield_fixtures
status_list_on_call 1 "[$(full_run_success 100)]"
status_list "[$(writer_status 200 failure 2026-09-05T12:05:00Z 4000)]"
workflow_runs "[${held_run}]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log "${fail_prefix}${writer_failure_remedy}"
if [[ "$(paste -sd' ' "$sleep_log")" != '32' ]]; then
  fail_case "expected one 32s hold, got: $(paste -sd' ' "$sleep_log")"
fi

echo 'case: a failed listing during a hold costs one poll'
reset_yield_fixtures
status_list_on_call 1 "[$(full_run_success 100)]"
status_list_on_call 2 "[$(full_run_success 100)]"
status_list_on_call 3 "[$(full_run_success 100)]"
status_list "[$(writer_status 200 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs_on_call 1 "[${held_run}]"
printf 'HTTP 502: bad gateway\n' >"$fixtures/${workflow_runs_key}.2.err"
workflow_runs "[${held_run_done}]"
jobs_raw 4000 "$full_run_jobs"
run_of_workflow 4000 777
writer_jobs 4000 success
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log "Carried forward: ci-lanes is success on ${sha}"
if [[ "$(paste -sd' ' "$sleep_log")" != '32 47' ]]; then
  fail_case "expected a second poll after the failed listing, got: $(paste -sd' ' "$sleep_log")"
fi
expect_no_log 'sending it again'

echo 'case: a rate-limited read ends a hold and fails closed'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs_on_call 1 "[${held_run}]"
for call in 2 3 4 5 6; do
  printf 'gh: API rate limit exceeded for installation ID 1 (HTTP 403)\n' >"$fixtures/${workflow_runs_key}.${call}.err"
done
workflow_runs "[${held_run}]"
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RATE_LIMIT_WAIT_SECONDS=0
expect_log "::error::could not list this workflow's runs on ${sha}"
expect_no_log 'Carried forward'
if [[ "$(head -1 "$sleep_log")" != 32 || "$(grep -c '^32$' "$sleep_log")" -ne 1 ]]; then
  fail_case "expected one 32s hold, got: $(paste -sd' ' "$sleep_log")"
fi

echo 'case: a rate-limited status read ends a hold and fails closed'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[${held_run}]"
for call in 2 3 4 5 6; do
  printf 'gh: API rate limit exceeded for installation ID 1 (HTTP 403)\n' >"$fixtures/${statuses_key}.${call}.err"
done
jobs_raw 4000 "$full_run_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RATE_LIMIT_WAIT_SECONDS=0
expect_no_log 'Carried forward'
if [[ "$(grep -c '^32$' "$sleep_log")" -ne 1 ]]; then
  fail_case "expected one 32s hold, got: $(paste -sd' ' "$sleep_log")"
fi
rm -f -- "$fixtures/${statuses_key}".*.err

echo 'case: yield-wait-seconds keeps waiting for a writer step, on the slower poll past 30s'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "$late_writer_runs"
writer_jobs 4000 running
for call in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do
  cp -- "$fixtures/${writer_jobs_key}.json" "$fixtures/${writer_jobs_key}.${call}.json"
done
writer_jobs 4000 success
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_log 'holding 32s (waited 30s of 720s).'
expect_no_log '::warning::the step'
if [[ "$(paste -sd' ' "$sleep_log")" != '5 10 15 32 47 47 47 47' ]]; then
  fail_case "expected writer polls backing off from 5s to the 30s ceiling, then hold polls from 32s, got: $(paste -sd' ' "$sleep_log")"
fi
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_log 'superseded'

echo 'case: a full-mode success does not wait for a sibling under yield-wait-seconds'
reset_yield_fixtures
workflow_runs "[$(completed_run 5000 failure),$(run_entry 5300 in_progress 2026-09-05T12:00:40Z)]"
jobs_for 5000 failure skipped
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720
expect_no_sleep
expect_gh_call "POST repos/${repository}/actions/runs/5000/rerun-failed-jobs"
expect_log "Re-ran 1 failed contract-only run(s) on ${sha}."

echo 'case: yield fails at once on a pending marker newer than the success'
reset_yield_fixtures
status_list "[$(writer_status 101 pending 2026-09-05T12:06:00Z 4000),$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "$late_writer_runs"
writer_jobs 4000 running
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "${superseded_prefix}${superseded_automatic}"
expect_no_sleep
expect_status_reads 1

echo 'case: yield fails closed when the status re-read fails during the writer wait'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "$late_writer_runs"
writer_running_then_success
printf '2-4\n' >"$fixtures/${statuses_key}.fail-on-call"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "${fail_prefix}${absent_remedy}"
expect_no_log 'Carried forward'
rm -f -- "$fixtures/${statuses_key}.fail-on-call"

echo 'case: yield fails closed when the status re-read cannot be parsed during the writer wait'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
status_list_on_call 2 'not json'
workflow_runs "$late_writer_runs"
writer_running_then_success
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "${fail_prefix}${absent_remedy}"
expect_no_log 'Carried forward'

attempt_one_jobs() {
  printf '{"total_count":%s,"jobs":%s}' "$(jq length <<<"$2")" "$2" \
    >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_${1}_attempts_1_jobs.json"
}
rerun_sibling_jobs='[{"name":"ci-status","conclusion":null}]'
echo 'case: yield ignores a re-run attempt of a contract-only sibling whose new jobs are not listed yet'
reset_yield_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "[$(attempt_entry 4000 in_progress 2026-09-05T12:00:00Z 1 2026-09-05T12:00:00Z),$(attempt_entry 4300 queued 2026-09-05T12:00:31Z 2 2026-09-05T12:05:02Z)]"
writer_running_then_success
jobs_raw 4300 "$rerun_sibling_jobs"
attempt_one_jobs 4300 '[{"name":"ci-status","conclusion":"failure"},{"name":"lint","conclusion":"skipped"},{"name":"test","conclusion":"skipped"}]'
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_log 'superseded'

echo 'case: yield is superseded by a re-run attempt of a full run'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(attempt_entry 4300 queued 2026-09-05T12:00:31Z 2 2026-09-05T12:05:02Z)]"
jobs_raw 4300 "$rerun_sibling_jobs"
attempt_one_jobs 4300 '[{"name":"changes","conclusion":"success"},{"name":"lint","conclusion":"failure"},{"name":"ci-status","conclusion":"failure"}]'
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log '::error::superseded by full run https://github.com/melodic-software/ci-workflows/actions/runs/4300'

echo 'case: yield counts a re-run attempt whose first attempt cannot be read as a full run'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(attempt_entry 4300 queued 2026-09-05T12:00:31Z 2 2026-09-05T12:05:02Z)]"
jobs_raw 4300 "$rerun_sibling_jobs"
printf '%s\n' 'gh: Internal Server Error (HTTP 500)' >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4300_attempts_1_jobs.err"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log '::error::superseded by full run https://github.com/melodic-software/ci-workflows/actions/runs/4300'
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4300_attempts_1_jobs.err"

echo 'case: yield with nothing in flight reads the status once and never waits'
reset_yield_fixtures
status_list "[$(bot_status 100 failure)]"
workflow_runs '[]'
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true CARRY_FORWARD_WAIT_SECONDS=60
expect_log "${fail_prefix}${failure_remedy}. ${manual_closing}"
expect_status_reads 1
expect_no_sleep

echo 'case: yield fails closed when the runs cannot be listed'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/${workflow_runs_key}.err"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "needs 'actions: read'"
expect_log "::error::could not list this workflow's runs on ${sha}, so a full run in flight cannot be ruled out; re-run this run."
expect_status_reads 0
rm -f -- "$fixtures/${workflow_runs_key}.err"

echo 'case: yield retries a transient listing failure'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs '[]'
printf '2\n' >"$fixtures/${workflow_runs_key}.fail-times"
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "Carried forward: ci-lanes is success on ${sha}"
rm -f -- "$fixtures/${workflow_runs_key}.fail-times"

echo 'case: a read resent after 5xx answers waits a full-jitter time under each ceiling'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs '[]'
printf '2\n' >"$fixtures/${workflow_runs_key}.fail-times"
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true GH_API_RETRY_BASE_SECONDS=4
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_log '(attempt 2 of 3).'
expect_log '(attempt 3 of 3).'
expect_calls "$workflow_runs_key" 3
jitter_second="$(sed -n 's/.*sending it again in \([0-9]*\)s (attempt 2 of 3).*/\1/p' "$log_file")"
jitter_third="$(sed -n 's/.*sending it again in \([0-9]*\)s (attempt 3 of 3).*/\1/p' "$log_file")"
if [[ ! "$jitter_second" =~ ^[0-9]+$ || ! "$jitter_third" =~ ^[0-9]+$ || "$jitter_second" -gt 4 || "$jitter_third" -gt 8 ]]; then
  fail_case "expected at most a 4s then an 8s wait, got: ${jitter_second:-none} ${jitter_third:-none}"
fi
rm -f -- "$fixtures/${workflow_runs_key}.fail-times"

echo 'case: an invalid yield-to-full-run value is rejected'
reset_yield_fixtures
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=yes
expect_log "::error::yield-to-full-run must be 'true' or 'false', got: yes"
expect_no_gh_calls_at_all

echo 'case: yield-to-full-run does not change full mode'
reset_yield_fixtures
run_case 0 'success success' pass false true YIELD_TO_FULL_RUN=true
expect_log 'All lanes passed or were skipped.'
expect_no_gh_call 'actions/'

echo 'case: a full-mode success logs each failed run it considered and why'
reset_yield_fixtures
workflow_runs "[$(completed_run 5000 failure),$(completed_run 5100 failure)]"
jobs_for 5000 failure skipped
jobs_for 5100 failure success
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true RERUN_WAIT_SECONDS=0
expect_log "Failed run(s) of this workflow on ${sha} to consider for a re-run: 5000 5100."
expect_log "Re-running failed contract-only run 5000 on ${sha}."
expect_log "Not re-running failed run 5100 on ${sha}: its latest attempt is not contract-only"

rerun_runs_count="$calls/${workflow_runs_key}.count"
inflight_contract_only_jobs='[{"name":"lint","status":"completed","conclusion":"skipped"},{"name":"ci-status","status":"in_progress","conclusion":null}]'
inflight_full_jobs='[{"name":"changes","status":"completed","conclusion":"success"},{"name":"lint","status":"in_progress","conclusion":null},{"name":"ci-status","status":"queued","conclusion":null}]'

expect_rerun_after_last_listing() {
  local last_listing rerun_line
  last_listing="$(grep -nF 'actions/workflows/777/runs' "$gh_log" | tail -n1 | cut -d: -f1)"
  rerun_line="$(grep -nF "actions/runs/${1}/rerun-failed-jobs" "$gh_log" | head -n1 | cut -d: -f1)"
  if [[ -z "$last_listing" || -z "$rerun_line" || "$rerun_line" -le "$last_listing" ]]; then
    fail_case "expected the re-run of ${1} after the last run listing, got:" "$gh_log"
  fi
}

echo 'case: under yield a full-mode success waits for an in-flight contract-only sibling, then re-runs it'
reset_yield_fixtures
workflow_runs_on_call 1 "[$(completed_run 5000 failure),$(run_entry 5300 in_progress 2026-09-05T12:00:40Z)]"
workflow_runs "[$(completed_run 5000 failure),$(completed_run 5300 failure)]"
jobs_for 5000 failure skipped
printf '{"jobs":%s}' "$inflight_contract_only_jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5300_jobs.1.json"
jobs_for 5300 failure skipped
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true YIELD_TO_FULL_RUN=true
expect_log "Waiting 10s for in-flight run(s) 5300 on ${sha} to finish before re-running failed contract-only runs."
expect_gh_call "POST repos/${repository}/actions/runs/5300/rerun-failed-jobs"
expect_rerun_after_last_listing 5000
expect_rerun_after_last_listing 5300
expect_log "Re-ran 2 failed contract-only run(s) on ${sha}."

echo 'case: the in-flight wait leaves an alias job out of a contract-only sibling'"'"'s count, given alias-jobs'
reset_yield_fixtures
workflow_runs_on_call 1 "[$(completed_run 5000 failure),$(run_entry 5300 in_progress 2026-09-05T12:00:40Z)]"
workflow_runs "[$(completed_run 5000 failure),$(completed_run 5300 failure)]"
jobs_for 5000 failure skipped
printf '{"jobs":%s}' '[{"name":"lint","status":"completed","conclusion":"skipped"},{"name":"ci-status","status":"completed","conclusion":"failure"},{"name":"old-gate","status":"in_progress","conclusion":null}]' >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5300_jobs.1.json"
jobs_for 5300 failure skipped
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true YIELD_TO_FULL_RUN=true ALIAS_JOBS='old-gate'
expect_log "Waiting 10s for in-flight run(s) 5300 on ${sha} to finish before re-running failed contract-only runs."
expect_gh_call "POST repos/${repository}/actions/runs/5300/rerun-failed-jobs"

echo 'case: with a carry-forward wait of 0 a full-mode success also waits for an in-flight contract-only sibling'
reset_yield_fixtures
workflow_runs_on_call 1 "[$(run_entry 5300 in_progress 2026-09-05T12:00:40Z)]"
workflow_runs "[$(completed_run 5300 failure)]"
printf '{"jobs":%s}' "$inflight_contract_only_jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5300_jobs.1.json"
jobs_for 5300 failure skipped
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true CARRY_FORWARD_WAIT_SECONDS=0
expect_gh_call "POST repos/${repository}/actions/runs/5300/rerun-failed-jobs"

echo 'case: a full-mode success does not wait for an in-flight full run'
reset_yield_fixtures
workflow_runs "[$(completed_run 5000 failure),$(run_entry 5300 in_progress 2026-09-05T12:00:40Z)]"
jobs_for 5000 failure skipped
jobs_raw 5300 "$inflight_full_jobs"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true YIELD_TO_FULL_RUN=true
expect_no_sleep
expect_gh_call "POST repos/${repository}/actions/runs/5000/rerun-failed-jobs"
expect_no_gh_call 'actions/runs/5300/rerun-failed-jobs'

echo 'case: a full-mode wait reads the jobs of an in-flight full run once across its polls'
reset_yield_fixtures
workflow_runs_on_call 1 "[$(run_entry 5300 in_progress 2026-09-05T12:00:40Z),$(run_entry 5400 in_progress 2026-09-05T12:00:50Z)]"
workflow_runs_on_call 2 "[$(run_entry 5300 in_progress 2026-09-05T12:00:40Z),$(run_entry 5400 in_progress 2026-09-05T12:00:50Z)]"
workflow_runs "[$(completed_run 5300 failure),$(run_entry 5400 in_progress 2026-09-05T12:00:50Z)]"
printf '{"jobs":%s}' "$inflight_contract_only_jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5300_jobs.1.json"
printf '{"jobs":%s}' "$inflight_contract_only_jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5300_jobs.2.json"
jobs_for 5300 failure skipped
jobs_raw 5400 "$inflight_full_jobs"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true YIELD_TO_FULL_RUN=true
if [[ "$(paste -sd' ' "$sleep_log")" != '10 20' ]]; then
  fail_case "expected sleeps of 10s and 20s, got: $(paste -sd' ' "$sleep_log")"
fi
expect_calls GET_repos_melodic-software_ci-workflows_actions_runs_5400_jobs 1
expect_calls GET_repos_melodic-software_ci-workflows_actions_runs_5300_jobs 3
expect_gh_call "POST repos/${repository}/actions/runs/5300/rerun-failed-jobs"
expect_no_gh_call 'actions/runs/5400/rerun-failed-jobs'

echo 'case: with a carry-forward wait above 0 and no yield a full-mode success does not wait'
reset_yield_fixtures
workflow_runs "[$(run_entry 5300 in_progress 2026-09-05T12:00:40Z)]"
jobs_raw 5300 "$inflight_contract_only_jobs"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true CARRY_FORWARD_WAIT_SECONDS=60
expect_no_sleep
expect_no_gh_call 'actions/runs/5300/jobs'

echo 'case: a full-mode success waits for an in-flight sibling whose jobs cannot be read'
reset_yield_fixtures
workflow_runs_on_call 1 "[$(run_entry 5300 in_progress 2026-09-05T12:00:40Z)]"
workflow_runs "[$(completed_run 5300 failure)]"
printf '1\n' >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5300_jobs.fail-on-call"
jobs_for 5300 failure skipped
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true YIELD_TO_FULL_RUN=true
expect_log 'Waiting 10s for in-flight run(s) 5300'
expect_gh_call "POST repos/${repository}/actions/runs/5300/rerun-failed-jobs"
expect_no_log 'sending it again'
rm -f -- "$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_5300_jobs.fail-on-call"

echo 'case: a full-mode success stops waiting at the ceiling and still re-runs what completed'
reset_yield_fixtures
workflow_runs "[$(completed_run 5000 failure),$(run_entry 5300 in_progress 2026-09-05T12:00:40Z)]"
jobs_for 5000 failure skipped
jobs_raw 5300 "$inflight_contract_only_jobs"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true YIELD_TO_FULL_RUN=true
expect_log "::warning::contract-only run(s) 5300 still in flight on ${sha} after 90s; not waiting longer to re-run them."
expect_gh_call "POST repos/${repository}/actions/runs/5000/rerun-failed-jobs"
expect_no_gh_call 'actions/runs/5300/rerun-failed-jobs'
if [[ "$(awk '{ total += $1 } END { print total + 0 }' "$sleep_log")" -ne 90 ]]; then
  fail_case "expected the wait to sleep 90s in total, got: $(paste -sd' ' "$sleep_log")"
fi
if [[ "$(paste -sd' ' "$sleep_log")" != '10 20 47 13' ]]; then
  fail_case "expected sleeps backing off from 10s, the last cut to the ceiling, got: $(paste -sd' ' "$sleep_log")"
fi
if [[ "$(cat "$rerun_runs_count")" -ne 5 ]]; then
  fail_case "expected 5 run listings (one per poll at 0, 10, 30, 77 and 90s), got: $(cat "$rerun_runs_count")"
fi

echo 'case: rerun-wait-seconds sets the ceiling of the in-flight wait'
reset_yield_fixtures
workflow_runs "[$(run_entry 5300 in_progress 2026-09-05T12:00:40Z)]"
jobs_raw 5300 "$inflight_contract_only_jobs"
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true YIELD_TO_FULL_RUN=true RERUN_WAIT_SECONDS=30
expect_log "::warning::contract-only run(s) 5300 still in flight on ${sha} after 30s; not waiting longer to re-run them."
if [[ "$(awk '{ total += $1 } END { print total + 0 }' "$sleep_log")" -ne 30 ]]; then
  fail_case "expected the wait to sleep 30s in total, got: $(paste -sd' ' "$sleep_log")"
fi

echo 'case: rerun-wait-seconds 0 never waits'
run_case 0 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true YIELD_TO_FULL_RUN=true RERUN_WAIT_SECONDS=0
expect_no_sleep
expect_no_gh_call 'actions/runs/5300/jobs'

echo 'case: a non-numeric rerun-wait-seconds is rejected'
run_case 1 'success success' pass false true RERUN_CONTRACT_ONLY_SIBLINGS=true RERUN_WAIT_SECONDS=soon
expect_log '::error::rerun-wait-seconds must be a non-negative integer number of seconds, got: soon'
expect_no_gh_calls_at_all

for bad_ceiling in soon 08; do
  echo "case: yield-wait-seconds ${bad_ceiling} is rejected"
  run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS="$bad_ceiling"
  expect_log "::error::yield-wait-seconds must be a non-negative integer number of seconds, got: ${bad_ceiling}"
done

reset_yield_fixtures

runs_key_prefix='GET_repos_melodic-software_ci-workflows_actions_runs'
writer_run() {
  printf '{"id":%s,"workflow_id":777,"head_sha":"%s","run_started_at":"%s","run_attempt":%s}' "$1" "$sha" "$2" "${3:-1}" \
    >"$fixtures/${runs_key_prefix}_${1}.json"
}
listed_run() {
  printf '{"id":%s,"status":"completed","conclusion":"%s","run_attempt":%s,"run_started_at":"%s"}' "$1" "$2" "$3" "$4"
}
gate_jobs_json() {
  jq -c --argjson gate "$(writer_gate_job "$2" "${3:-}")" '. + [$gate]' <<<"$1"
}
completed_gate_jobs() {
  printf '{"jobs":%s}' "$(gate_jobs_json "$2" "$3" "${4:-}")" >"$fixtures/${runs_key_prefix}_${1}_jobs.json"
}
skipped_lanes='[{"name":"lint","status":"completed","conclusion":"skipped"},{"name":"test","status":"completed","conclusion":"skipped"}]'
docs_only_lanes='[{"name":"changes","status":"completed","conclusion":"success"},{"name":"lint","status":"completed","conclusion":"skipped"},{"name":"test","status":"completed","conclusion":"skipped"}]'
writer_started='2026-09-05T12:00:00Z'
newer_started='2026-09-05T12:10:00Z'
older_started='2026-09-05T11:50:00Z'
not_full_warning="::warning::the newest ci-lanes success on ${sha} names run 4100, which is not a full run of this workflow"
clear_writer_fixtures() {
  local id
  for id in 4100 3900 4500 4600; do
    rm -f -- "${fixtures:?}/${runs_key_prefix:?}_${id}".*
  done
}
reset_writer_fixtures() {
  reset_yield_fixtures
  clear_writer_fixtures
  writer_run 4100 "$writer_started"
  status_list "[$(full_run_success 100)]"
}

echo 'case: a success naming a contract-only run is rejected'
reset_writer_fixtures
completed_gate_jobs 4100 "$skipped_lanes" success
run_case 1 'skipped skipped' pass true
expect_log "${not_full_warning} (its jobs read contract); ignoring it."
expect_log "${fail_prefix}${absent_remedy}"

echo 'case: a success naming a re-run whose first attempt is contract-only is rejected'
reset_writer_fixtures
writer_run 4100 "$writer_started" 2
attempt_one_jobs 4100 "$(gate_jobs_json "$skipped_lanes" success)"
run_case 1 'skipped skipped' pass true
expect_log "${not_full_warning} (its jobs read contract); ignoring it."
expect_gh_call "GET repos/${repository}/actions/runs/4100/attempts/1/jobs"

echo 'case: a re-run writer whose first attempt cannot be read fails closed'
reset_writer_fixtures
writer_run 4100 "$writer_started" 2
printf '%s\n' 'gh: Internal Server Error (HTTP 500)' >"$fixtures/${runs_key_prefix}_4100_attempts_1_jobs.err"
run_case 1 'skipped skipped' pass true
expect_log "::warning::could not read repos/${repository}/actions/runs/4100/attempts/1/jobs (HTTP 500)."
expect_no_log 'Carried forward'

echo 'case: a docs-only full run, lanes skipped but change detection run, is accepted as the writer'
reset_writer_fixtures
completed_gate_jobs 4100 "$docs_only_lanes" success
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a writer whose jobs page is incomplete is rejected'
reset_writer_fixtures
printf '{"total_count":150,"jobs":%s}' "$(gate_jobs_json "$docs_only_lanes" success)" >"$fixtures/${runs_key_prefix}_4100_jobs.json"
run_case 1 'skipped skipped' pass true
expect_log "${not_full_warning} (its jobs read unknown); ignoring it."

echo 'case: a writer whose jobs cannot be read fails closed'
reset_writer_fixtures
rm -f -- "$fixtures/${runs_key_prefix}_4100_jobs.json"
printf '%s\n' 'gh: Internal Server Error (HTTP 500)' >"$fixtures/${runs_key_prefix}_4100_jobs.err"
run_case 1 'skipped skipped' pass true
expect_log "::warning::could not read repos/${repository}/actions/runs/4100/jobs (HTTP 500)."
expect_no_log 'Carried forward'

echo 'case: a writer run deleted by retention (404) fails closed'
reset_writer_fixtures
rm -f -- "$fixtures/${runs_key_prefix}_4100.json"
printf '%s\n' 'gh: Not Found (HTTP 404)' >"$fixtures/${runs_key_prefix}_4100.err"
run_case 1 'skipped skipped' pass true
expect_log "::warning::could not read repos/${repository}/actions/runs/4100 (HTTP 404)."
expect_no_log 'Carried forward'

echo 'case: a newer full run whose aggregate step failed discards the carried success'
reset_writer_fixtures
workflow_runs "[$(listed_run 4100 success 1 "$writer_started"),$(listed_run 4500 failure 1 "$newer_started")]"
writer_jobs 4500 failure
run_case 1 'skipped skipped' pass true
expect_log "::warning::the newest ci-lanes success on ${sha} names run 4100, but newer full run 4500 on this SHA ended step 'Aggregate lane results' of job 'ci-status' with failure; ignoring it."
expect_log "${fail_prefix}${absent_remedy}"
expect_calls "${runs_key_prefix}_4100_jobs" 1

echo 'case: a newer full run that concluded cancelled with a failed aggregate step discards the carry'
reset_writer_fixtures
workflow_runs "[$(listed_run 4500 cancelled 1 "$newer_started")]"
writer_jobs 4500 failure cancelled
run_case 1 'skipped skipped' pass true
expect_log 'but newer full run 4500 on this SHA ended step'
expect_no_log 'Carried forward'

echo 'case: a newer full run whose aggregate step was skipped is ignored'
reset_writer_fixtures
workflow_runs "[$(listed_run 4500 cancelled 1 "$newer_started")]"
writer_jobs 4500 skipped cancelled
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_gh_call "GET repos/${repository}/actions/runs/4500/jobs"

echo 'case: a newer full run with no aggregate step listed is ignored'
reset_writer_fixtures
workflow_runs "[$(listed_run 4500 cancelled 1 "$newer_started")]"
jobs_raw 4500 '[{"name":"lint","status":"completed","conclusion":"cancelled"},{"name":"ci-status","status":"completed","conclusion":"cancelled","steps":[]}]'
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"

for contract_fix in 'title fix' 'do-not-merge label removed'; do
  echo "case: a newer full run that failed only its contract check does not discard the carry (${contract_fix})"
  reset_writer_fixtures
  workflow_runs "[$(listed_run 4500 failure 1 "$newer_started")]"
  writer_jobs 4500 success failure
  run_case 0 'skipped skipped' pass true
  expect_log "Carried forward: ci-lanes is success on ${sha}"
done

echo 'case: a newer contract-only run that failed does not discard the carry'
reset_writer_fixtures
workflow_runs "[$(listed_run 4500 failure 1 "$newer_started")]"
completed_gate_jobs 4500 "$skipped_lanes" failure
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: newer is the latest attempt start time, not the run id'
reset_writer_fixtures
workflow_runs "[$(listed_run 3900 failure 2 "$newer_started"),$(listed_run 4600 failure 1 "$older_started")]"
writer_jobs 3900 failure
attempt_one_jobs 3900 "$(gate_jobs_json "$docs_only_lanes" failure)"
writer_jobs 4600 failure
run_case 1 'skipped skipped' pass true
expect_log 'but newer full run 3900 on this SHA ended step'
expect_no_gh_call 'actions/runs/4600/jobs'

echo 'case: an older full run whose aggregate step failed does not discard the carry'
reset_writer_fixtures
workflow_runs "[$(listed_run 4600 failure 1 "$older_started")]"
writer_jobs 4600 failure
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_gh_call 'actions/runs/4600/jobs'

echo 'case: a run listing that fails while verifying the writer fails closed'
reset_writer_fixtures
printf '%s\n' 'gh: Internal Server Error (HTTP 500)' >"$fixtures/${workflow_runs_key}.err"
run_case 1 'skipped skipped' pass true
expect_log "::warning::could not read repos/${repository}/actions/workflows/777/runs (HTTP 500)."
expect_no_log 'Carried forward'

echo 'case: a newer full run whose jobs cannot be read discards the carry'
reset_writer_fixtures
workflow_runs "[$(listed_run 4500 failure 1 "$newer_started")]"
printf '%s\n' 'gh: Internal Server Error (HTTP 500)' >"$fixtures/${runs_key_prefix}_4500_jobs.err"
run_case 1 'skipped skipped' pass true
expect_log 'Cannot rule out a newer verdict from run 4500'
expect_no_log 'Carried forward'

echo 'case: the wait reuses its own run listing and the writer jobs read'
reset_writer_fixtures
workflow_runs "[$(listed_run 4500 success 1 "$newer_started")]"
writer_jobs 4500 success
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=30
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_calls "$workflow_runs_key" 1
expect_calls "${runs_key_prefix}_4100_jobs" 1

echo 'case: carrying one success makes at most two extra API calls'
reset_writer_fixtures
workflow_runs '[]'
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_calls "${runs_key_prefix}_4100_jobs" 1
if [[ "$(wc -l <"$gh_log")" -gt 7 ]]; then
  fail_case "expected at most 7 API calls, got $(wc -l <"$gh_log")" "$gh_log"
fi

clear_writer_fixtures
run_of_workflow 4100 777
reset_yield_fixtures

row_of_run() {
  printf '{"id":%s,"status":"%s","conclusion":"success","workflow_id":%s,"head_sha":"%s","run_attempt":1,"run_started_at":"%s"}' \
    "$1" "${4:-completed}" "$2" "$3" "$writer_started"
}

echo "case: a carried writer row in the listing with another workflow_id is ignored"
reset_writer_fixtures
workflow_runs "[$(row_of_run 4100 888 "$sha")]"
run_case 1 'skipped skipped' pass true
expect_log "::warning::the newest ci-lanes success on ${sha} was written by run 4100 of workflow 888, not this workflow (777); ignoring it."
expect_calls "${runs_key_prefix}_4100" 0

echo "case: a carried writer row in the listing with another head_sha is ignored"
reset_writer_fixtures
workflow_runs "[$(row_of_run 4100 777 cafebabecafebabecafebabecafebabecafebabe)]"
run_case 1 'skipped skipped' pass true
expect_log "::warning::the newest ci-lanes success on ${sha} names run 4100, which ran on cafebabecafebabecafebabecafebabecafebabe; ignoring it."
expect_calls "${runs_key_prefix}_4100" 0

echo 'case: a carried writer row in the listing replaces the writer run read'
reset_writer_fixtures
workflow_runs "[$(row_of_run 4100 777 "$sha")]"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_calls "${runs_key_prefix}_4100" 0

echo 'case: a writer missing from the listing is read exactly once'
reset_writer_fixtures
workflow_runs '[]'
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_calls "${runs_key_prefix}_4100" 1

echo 'case: a writer row without its head_sha falls back to one writer run read'
reset_writer_fixtures
workflow_runs '[{"id":4100,"status":"completed","workflow_id":777}]'
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_calls "${runs_key_prefix}_4100" 1

echo 'case: a multi-poll yield carry reads this run, its jobs and the writer run at most once'
reset_writer_fixtures
status_list "[$(writer_status 100 success 2026-09-05T12:05:00Z 4000)]"
workflow_runs "[$(row_of_run 4000 777 "$sha" in_progress),$(run_entry 4300 in_progress 2026-09-05T12:00:31Z)]"
writer_running_then_success
jobs_raw 4300 "$contract_only_jobs"
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true RERUN_CONTRACT_ONLY_SIBLINGS=true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_status_reads 2
expect_calls "$graphql_key" 1
expect_calls "$current_run_key" 0
expect_calls "${runs_key_prefix}_4242_jobs" 1
expect_calls "${runs_key_prefix}_4000" 0
if [[ "$(wc -l <"$gh_log")" -gt 15 ]]; then
  fail_case "expected at most 15 API calls (17 at 834f4e1, less 2), got $(wc -l <"$gh_log")" "$gh_log"
fi

clear_writer_fixtures
run_of_workflow 4100 777
run_of_workflow 4000 777
reset_yield_fixtures

own_jobs_key='GET_repos_melodic-software_ci-workflows_actions_runs_4242_jobs'
own_jobs() {
  printf '{"jobs":%s}' "$1" >"$fixtures/${own_jobs_key}${2:+.$2}.json"
}
clear_own_jobs() {
  rm -f -- "$fixtures/${own_jobs_key}".*.json
  install_step_fixtures
}
expect_total_sleep_at_most() {
  local total=0 seconds
  while read -r seconds; do
    total=$((total + seconds))
  done <"$sleep_log"
  if [[ "$total" -le 0 || "$total" -gt "$1" ]]; then
    fail_case "expected a total sleep in 1..$1 seconds, got $total" "$sleep_log"
  fi
}
own_cause_prefix="::warning::could not identify this run's gate job and running step in repos/${repository}/actions/runs/4242/jobs: "
running_contract_step='{"name":"Check the pull-request contract","status":"in_progress","conclusion":null}'
running_aggregate_step='{"name":"Aggregate lane results","status":"in_progress","conclusion":null}'

echo 'case: a sibling job still listed as queued does not hide the gate job'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
own_jobs "[{\"name\":\"lint\",\"status\":\"queued\",\"conclusion\":null},${own_gate_job}]"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_sleep

echo 'case: an extra non-gate job that ran does not hide the gate job'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
own_jobs "[{\"name\":\"docs-check / fix-docs\",\"status\":\"completed\",\"conclusion\":\"success\",\"runner_name\":\"GitHub Actions 3\"},${own_gate_job}]"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: the yield listing resolves the gate job past a lagging sibling of this run'
reset_yield_fixtures
status_list '[]'
own_jobs "[{\"name\":\"lint\",\"status\":\"queued\",\"conclusion\":null},${own_gate_job}]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z)]"
jobs_raw 4300 "$contract_only_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "${fail_prefix}${absent_remedy}"
expect_no_log 'superseded'

echo 'case: a step listed as in_progress only on the second read resolves after one retry'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
own_jobs "[{\"name\":\"lint\",\"conclusion\":\"skipped\"},{\"id\":9100,\"name\":\"ci-status\",\"status\":\"in_progress\",\"conclusion\":null,\"runner_name\":\"${own_runner}\",\"steps\":[{\"name\":\"Check the pull-request contract\",\"status\":\"completed\",\"conclusion\":\"success\"},{\"name\":\"Aggregate lane results\",\"status\":\"queued\",\"conclusion\":null}]}]" 1
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
if [[ "$(cat "$sleep_log")" != 1 ]]; then
  fail_case "expected one 1-second sleep before the second read, got: $(tr '\n' ' ' <"$sleep_log")"
fi
clear_own_jobs

echo 'case: an empty job.check_run_id and runner name fail closed naming the cause'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
run_case 1 'skipped skipped' pass true true RUNNER_NAME=
expect_log "${own_cause_prefix}job.check_run_id and RUNNER_NAME are both empty, so this run's own job has no key."
expect_no_log 'Carried forward'
expect_no_gh_call "actions/runs/4100/jobs"

echo 'case: a step-name naming a completed step fails closed'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
run_case 1 'skipped skipped' pass true true 'STEP_NAME=Check the pull-request contract'
expect_log "${own_cause_prefix}job 'ci-status' has no in-progress step named 'Check the pull-request contract' after 9 reads."
expect_no_log 'Carried forward'

echo 'case: a job name carrying a field separator and a newline is never evaluated'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
injected_marker="$temporary_directory/injected"
rm -f -- "$injected_marker"
jq -cn --arg runner "$own_runner" --arg marker "$injected_marker" \
  '{jobs: [{id: 9100, name: ("ci-status\u001fx\u001fx\u001fGITHUB_RUN_ID[$(touch " + $marker + ")]\nsteps"), status: "in_progress", conclusion: null, runner_name: $runner,
    steps: []}]}' \
  >"$fixtures/${own_jobs_key}.json"
run_case 1 'skipped skipped' pass true
expect_no_log 'Carried forward'
if [[ -e "$injected_marker" ]]; then
  fail_case 'a job name was evaluated by bash'
fi
clear_own_jobs

check_job_key='GET_repos_melodic-software_ci-workflows_actions_jobs_9100'
check_job() {
  jq -c --argjson run "$2" '. + {run_id: $run}' <<<"$own_gate_job" >"$fixtures/${check_job_key}.json"
}
check_job_cause_prefix="::warning::could not identify this run's gate job and running step in repos/${repository}/actions/jobs/9100: "

echo 'case: job.check_run_id reads the gate job of this run directly'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
check_job 9100 4242
run_case 0 'skipped skipped' pass true true JOB_CHECK_RUN_ID=9100 RUNNER_NAME=
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_log "This run's gate job is 'ci-status' (REST id 9100, job.check_run_id 9100), found by job.check_run_id 9100 in run 4242."
expect_gh_call "GET repos/${repository}/actions/jobs/9100"
expect_no_gh_call "actions/runs/4242/jobs"
expect_no_sleep

echo 'case: an empty job.check_run_id falls back to the runner-name match'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
run_case 0 'skipped skipped' pass true true JOB_CHECK_RUN_ID=
expect_log "found by runner '${own_runner}'."
expect_gh_call "GET repos/${repository}/actions/runs/4242/jobs"
expect_no_gh_call "actions/jobs/"

echo 'case: a job.check_run_id of another run fails closed'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
check_job 9100 5555
run_case 1 'skipped skipped' pass true true JOB_CHECK_RUN_ID=9100
expect_log "${check_job_cause_prefix}no job matched job.check_run_id 9100 in run 4242 after 9 reads."
expect_no_log 'Carried forward'
expect_no_gh_call "actions/runs/4242/jobs"
rm -f -- "$fixtures/${check_job_key}.json"

lagging_check_job() {
  jq -c --arg status "$1" '. + {run_id: 4242, status: $status, steps: []}' <<<"$own_gate_job" >"$fixtures/${check_job_key}.json"
}

echo 'case: job.check_run_id with step-name carries forward while the API lags the job status and steps'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
lagging_check_job queued
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true JOB_CHECK_RUN_ID=9100 'STEP_NAME=Aggregate lane results'
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_log "This run's gate job is 'ci-status' (REST id 9100, job.check_run_id 9100), found by job.check_run_id 9100 in run 4242."
expect_no_sleep

echo 'case: job.check_run_id with step-name carries forward when the listed steps omit the running step'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
jq -c '. + {run_id: 4242, steps: [{name: "Check the pull-request contract", status: "completed", conclusion: "success"}]}' <<<"$own_gate_job" >"$fixtures/${check_job_key}.json"
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true JOB_CHECK_RUN_ID=9100 'STEP_NAME=Aggregate lane results'
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_sleep
lagging_check_job queued

echo 'case: job.check_run_id without step-name still needs the running step listed'
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true JOB_CHECK_RUN_ID=9100
expect_log "${check_job_cause_prefix}job 'ci-status' has no in-progress step after 9 reads."
expect_no_log 'Carried forward'

echo 'case: the own-job lookup sends its etag on every read after the first'
printf '%s' '"job-v1"' >"$fixtures/${check_job_key}.etag"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true JOB_CHECK_RUN_ID=9100
expect_log "${check_job_cause_prefix}job 'ci-status' has no in-progress step after 9 reads."
if [[ "$(grep -cF -- 'If-None-Match: "job-v1"' "$gh_log")" != 8 ]]; then
  fail_case "expected 8 conditional job reads, got: $(grep -cF -- 'If-None-Match: "job-v1"' "$gh_log")"
fi
rm -f -- "$fixtures/${check_job_key}.etag"

echo 'case: job.check_run_id with a step-name listed only as completed fails closed'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
check_job 9100 4242
run_case 1 'skipped skipped' pass true true JOB_CHECK_RUN_ID=9100 'STEP_NAME=Check the pull-request contract'
expect_log "${check_job_cause_prefix}job 'ci-status' has no in-progress step named 'Check the pull-request contract' after 9 reads."
expect_no_log 'Carried forward'
rm -f -- "$fixtures/${check_job_key}.json"

writer_jobs_without_steps() {
  printf '{"total_count":2,"jobs":[{"name":"lint","status":"completed","conclusion":"success","steps":[]},{"name":"ci-status","status":"completed","conclusion":"%s","steps":[]}]}' "$2" \
    >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_${1}_jobs.json"
}

echo 'case: a re-run carries forward a success whose completed writer job lists no steps'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
writer_jobs_without_steps 4100 success
lagging_check_job in_progress
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true JOB_CHECK_RUN_ID=9100 'STEP_NAME=Aggregate lane results'
expect_log "Carried forward: ci-lanes is success on ${sha}"

echo 'case: a completed writer job that failed and lists no steps does not carry forward'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
writer_jobs_without_steps 4100 failure
lagging_check_job in_progress
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true JOB_CHECK_RUN_ID=9100 'STEP_NAME=Aggregate lane results'
expect_no_log 'Carried forward'
expect_log "${fail_prefix}"
rm -f -- "$fixtures/${check_job_key}.json"
install_step_fixtures

echo 'case: a job.check_run_id that is not a number fails closed before any jobs read'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
run_case 1 'skipped skipped' pass true true 'JOB_CHECK_RUN_ID=9100/../9200'
expect_log "::warning::could not identify this run's gate job and running step in repos/${repository}/actions/jobs: job.check_run_id is not a job id: 9100/../9200."
expect_no_gh_call "actions/jobs/"
expect_no_gh_call "actions/runs/4242/jobs"

echo 'case: an own job that never resolves fails closed after a bounded retry'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
run_case 1 'skipped skipped' pass true true 'RUNNER_NAME=other runner'
expect_log "${own_cause_prefix}no in-progress job matched runner 'other runner' after 9 reads."
expect_total_sleep_at_most 120
if [[ "$(awk '{ t += $1 } END { print t + 0 }' "$sleep_log")" != 120 ]]; then
  fail_case "expected the own-job lookup to sleep 120s in all, got: $(tr '\n' ' ' <"$sleep_log")"
fi
expect_no_log 'Carried forward'
expect_log "::error::the own-job lookup failed, so the ci-lanes success on ${sha} could not be verified: no in-progress job matched runner 'other runner' after 9 reads."
expect_no_log 'no successful ci-lanes status'

echo 'case: the own-job lookup reads again past eight 5xx answers, to its last read'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
printf '8\n' >"$fixtures/${own_jobs_key}.fail-times"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
rm -f -- "$fixtures/${own_jobs_key}.fail-times"

echo 'case: the own-job lookup sends each of its reads once'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
printf '99\n' >"$fixtures/${own_jobs_key}.fail-times"
run_case 1 'skipped skipped' pass true
expect_calls "$own_jobs_key" 9
expect_no_log 'sending it again'
expect_no_log 'Carried forward'
rm -f -- "$fixtures/${own_jobs_key}.fail-times"

expect_total_sleep() {
  if [[ "$(awk '{ t += $1 } END { print t + 0 }' "$sleep_log")" != "$1" ]]; then
    fail_case "expected $1s of sleep in all, got: $(tr '\n' ' ' <"$sleep_log")"
  fi
}

echo 'case: the yield run looks its own gate up before it lists the runs'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_gh_call_before "actions/runs/4242/jobs" "actions/workflows/777/runs"

echo 'case: a single status read looks its own gate up before it lists the runs'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
run_case 0 'skipped skipped' pass true
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_gh_call_before "actions/runs/4242/jobs" "actions/workflows/777/runs"

echo 'case: a single status read whose newest entry changes by the re-read does not carry forward'
reset_yield_fixtures
status_list_on_call 1 "[$(full_run_success 100)]"
status_list_on_call 2 "[$(full_run_success 100),$(writer_status 101 failure 2026-09-05T12:00:40Z 4300)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z)]"
run_case 1 'skipped skipped' pass true
expect_no_log 'Carried forward'
expect_log "::warning::the newest ci-lanes status on ${sha} changed while its writer was verified"
expect_status_reads 2

echo 'case: a single status read whose newest entry turns into another success by the re-read does not carry forward'
reset_yield_fixtures
status_list_on_call 1 "[$(full_run_success 100)]"
status_list_on_call 2 "[$(full_run_success 100),$(writer_status 101 success 2026-09-05T12:00:40Z 4300)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z)]"
run_case 1 'skipped skipped' pass true
expect_no_log 'Carried forward'

echo 'case: a single status read whose re-read fails does not carry forward'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
printf '%s\n' 2-4 >"$fixtures/${statuses_key}.fail-on-call"
run_case 1 'skipped skipped' pass true
rm -f -- "$fixtures/${statuses_key}.fail-on-call"
expect_no_log 'Carried forward'
expect_log "could not be read again"

echo 'case: a waiting run looks its own gate up before it lists the runs'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
run_case 0 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=30
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_gh_call_before "actions/runs/4242/jobs" "actions/workflows/777/runs"

echo 'case: a job found on the last read and a step never found share one 120s budget'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z)]"
jobs_raw 4300 "$contract_only_jobs"
for call in 1 2 3 4 5 6 7 8; do
  own_jobs '[]' "$call"
done
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true 'STEP_NAME=Aggregate'
expect_total_sleep 120
expect_calls "$own_jobs_key" 9
expect_no_log 'Carried forward'
clear_own_jobs

echo 'case: the carry-forward ceiling counts the own-job lookup'
reset_yield_fixtures
status_list '[]'
workflow_runs "[${earlier_full_run}]"
for call in 1 2 3 4 5 6 7 8; do
  own_jobs '[]' "$call"
done
run_case 1 'skipped skipped' pass true true CARRY_FORWARD_WAIT_SECONDS=200
expect_total_sleep 200
expect_calls "$own_jobs_key" 9
expect_log 'reached the 200s carry-forward-wait-seconds ceiling'
clear_own_jobs

echo 'case: a failed own-job lookup spends one 120s budget across the yield listing and the writer check'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
workflow_runs "[$(run_entry 4300 in_progress 2026-09-05T12:00:31Z)]"
jobs_raw 4300 "$contract_only_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true 'RUNNER_NAME=other runner'
expect_total_sleep 120
expect_calls "$own_jobs_key" 9
expect_log "::error::the own-job lookup failed"
expect_no_log 'no successful ci-lanes status'
if [[ "$(grep -cF -- '::warning::could not identify this run' "$log_file")" -ne 1 ]]; then
  fail_case 'expected exactly one own-gate warning, got:' "$log_file"
fi

echo 'case: a jobs API that answers 5xx on every read names the HTTP status and read count'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
echo 'gh: Internal Server Error (HTTP 500)' >"$fixtures/${own_jobs_key}.err"
run_case 1 'skipped skipped' pass true
expect_log "::error::the own-job lookup failed, so the ci-lanes success on ${sha} could not be verified: repos/${repository}/actions/runs/4242/jobs could not be read (HTTP 500) after 9 reads."
expect_calls "$own_jobs_key" 9
rm -f -- "$fixtures/${own_jobs_key}.err"

for refused in 403 429; do
  echo "case: an HTTP ${refused} on the own-job lookup fails at once"
  reset_yield_fixtures
  status_list "[$(full_run_success 100)]"
  echo "gh: refused (HTTP ${refused})" >"$fixtures/${own_jobs_key}.err"
  run_case 1 'skipped skipped' pass true
  expect_calls "$own_jobs_key" 1
  expect_no_sleep
  expect_log "could not be read (HTTP ${refused}) after 1 reads."
  rm -f -- "$fixtures/${own_jobs_key}.err"
done

echo 'case: two in-progress jobs on the same runner name fail closed'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
own_jobs "[{\"name\":\"other\",\"status\":\"in_progress\",\"conclusion\":null,\"runner_name\":\"${own_runner}\",\"steps\":[]},${own_gate_job}]"
run_case 1 'skipped skipped' pass true
expect_log "${own_cause_prefix}2 in-progress jobs matched runner '${own_runner}' after 9 reads; a runner name is not unique."
expect_no_log 'Carried forward'
clear_own_jobs

echo 'case: step-name picks the step that runs this action among parallel steps'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
own_jobs "[{\"id\":9100,\"name\":\"ci-status\",\"status\":\"in_progress\",\"conclusion\":null,\"runner_name\":\"${own_runner}\",\"steps\":[${running_contract_step},${running_aggregate_step}]}]"
run_case 0 'skipped skipped' pass true true 'STEP_NAME=Aggregate lane results'
expect_log "Carried forward: ci-lanes is success on ${sha}"
expect_no_sleep

echo 'case: without step-name, two in-progress steps fail closed naming the input'
run_case 1 'skipped skipped' pass true
expect_log "${own_cause_prefix}job 'ci-status' has 2 in-progress steps after 9 reads; set step-name to the name of the step that runs this action."
clear_own_jobs

echo 'case: a step-name no step of the gate job carries fails closed naming it'
reset_yield_fixtures
status_list "[$(full_run_success 100)]"
run_case 1 'skipped skipped' pass true true 'STEP_NAME=Aggregate'
expect_log "${own_cause_prefix}job 'ci-status' has no in-progress step named 'Aggregate' after 9 reads."
expect_total_sleep_at_most 120

cancelled_gate_jobs='[{"name":"lint","status":"completed","conclusion":"success"},{"name":"test","status":"completed","conclusion":"skipped"},{"name":"ci-status","status":"completed","conclusion":"cancelled","steps":[{"name":"Set up job","status":"completed","conclusion":"cancelled"}]}]'
cancelled_lane_jobs='[{"name":"lint","status":"completed","conclusion":"cancelled"},{"name":"ci-status","status":"completed","conclusion":"cancelled","steps":[{"name":"Set up job","status":"completed","conclusion":"cancelled"}]}]'
failed_lane_jobs='[{"name":"lint","status":"completed","conclusion":"failure"},{"name":"ci-status","status":"completed","conclusion":"cancelled","steps":[{"name":"Set up job","status":"completed","conclusion":"cancelled"}]}]'
cancelled_mid_step_jobs='[{"name":"lint","status":"completed","conclusion":"success"},{"name":"ci-status","status":"completed","conclusion":"cancelled","steps":[{"name":"Set up job","status":"completed","conclusion":"success"},{"name":"Aggregate lane results","status":"completed","conclusion":"cancelled"}]}]'
cancelled_full_attempt1='{"id":4000,"status":"completed","conclusion":"cancelled","run_attempt":1,"run_started_at":"2026-09-05T12:00:00Z"}'
cancelled_full_attempt2='{"id":4000,"status":"completed","conclusion":"cancelled","run_attempt":2,"run_started_at":"2026-09-05T12:02:00Z"}'
rerun_full_in_progress='{"id":4000,"status":"in_progress","conclusion":null,"run_attempt":2,"run_started_at":"2026-09-05T12:02:00Z"}'
rerun_full_done='{"id":4000,"status":"completed","conclusion":"success","run_attempt":2,"run_started_at":"2026-09-05T12:02:00Z"}'
pr_event_file="$temporary_directory/pr-event.json"
printf '{"pull_request":{"number":99}}\n' >"$pr_event_file"
pr_fixture_key='GET_repos_melodic-software_ci-workflows_pulls_99'
set_pr_fixture() {
  printf '{"state":"%s","head":{"sha":"%s"}}\n' "$1" "$2" >"$fixtures/${pr_fixture_key}.json"
}
set_pr_fixture open "$sha"

echo 'case: a held full run whose gate was cancelled before the step is re-run once and its retry carries forward'
reset_yield_fixtures
status_list_on_call 1 '[]'
status_list_on_call 2 '[]'
status_list_on_call 3 '[]'
status_list "[$(writer_status 200 success 2026-09-05T12:03:00Z 4000)]"
workflow_runs_on_call 1 "[${held_run}]"
workflow_runs_on_call 2 "[${cancelled_full_attempt1}]"
workflow_runs_on_call 3 "[${cancelled_full_attempt1}]"
workflow_runs_on_call 4 "[${rerun_full_in_progress}]"
workflow_runs "[${rerun_full_done}]"
printf '{"total_count":3,"jobs":%s}' "$cancelled_gate_jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4000_jobs.1.json"
printf '{"total_count":3,"jobs":%s}' "$cancelled_gate_jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4000_jobs.2.json"
writer_jobs 4000 success
run_of_workflow 4000 777
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
expect_gh_call "GET repos/${repository}/pulls/99"
expect_gh_call "POST repos/${repository}/actions/runs/4000/rerun-failed-jobs"
expect_calls POST_repos_melodic-software_ci-workflows_actions_runs_4000_rerun-failed-jobs 1
expect_log 'Re-running cancelled gate job of full run 4000 (attempt 1)'
expect_log "Carried forward: ci-lanes is success on ${sha}"
rm -f -- "$fixtures"/GET_repos_melodic-software_ci-workflows_actions_runs_4000_jobs.*.json

echo 'case: an already-cancelled attempt-1 full run is re-run once even when it ended before the first listing'
reset_yield_fixtures
status_list_on_call 1 '[]'
status_list "[$(writer_status 200 success 2026-09-05T12:03:00Z 4000)]"
workflow_runs_on_call 1 "[${cancelled_full_attempt1}]"
workflow_runs "[${rerun_full_done}]"
printf '{"total_count":3,"jobs":%s}' "$cancelled_gate_jobs" >"$fixtures/GET_repos_melodic-software_ci-workflows_actions_runs_4000_jobs.1.json"
writer_jobs 4000 success
run_of_workflow 4000 777
run_case 0 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
expect_calls POST_repos_melodic-software_ci-workflows_actions_runs_4000_rerun-failed-jobs 1
expect_log "Carried forward: ci-lanes is success on ${sha}"
rm -f -- "$fixtures"/GET_repos_melodic-software_ci-workflows_actions_runs_4000_jobs.*.json

echo 'case: a full run whose retry attempt 2 also concludes cancelled is never re-run a second time'
reset_yield_fixtures
status_list '[]'
workflow_runs_on_call 1 "[${cancelled_full_attempt1}]"
workflow_runs "[${cancelled_full_attempt2}]"
jobs_raw 4000 "$cancelled_gate_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
expect_calls POST_repos_melodic-software_ci-workflows_actions_runs_4000_rerun-failed-jobs 1
expect_no_log 'Carried forward'

echo 'case: an already-completed attempt-2 cancelled full run is not re-run'
reset_yield_fixtures
status_list '[]'
workflow_runs "[${cancelled_full_attempt2}]"
jobs_raw 4000 "$cancelled_gate_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
expect_no_gh_call 'rerun-failed-jobs'

echo 'case: a cancelled full run on an outdated PR head is never re-run'
reset_yield_fixtures
status_list '[]'
workflow_runs "[${cancelled_full_attempt1}]"
jobs_raw 4000 "$cancelled_gate_jobs"
set_pr_fixture open cafebabecafebabecafebabecafebabecafebabe
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
expect_no_gh_call 'rerun-failed-jobs'
expect_log "Not re-running cancelled full run 4000 on ${sha}: pull request #99 is open on cafebabecafebabecafebabecafebabecafebabe."

echo 'case: a cancelled full run on a closed PR is never re-run'
reset_yield_fixtures
status_list '[]'
workflow_runs "[${cancelled_full_attempt1}]"
jobs_raw 4000 "$cancelled_gate_jobs"
set_pr_fixture closed "$sha"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
expect_no_gh_call 'rerun-failed-jobs'
expect_log "Not re-running cancelled full run 4000 on ${sha}: pull request #99 is closed on ${sha}."

echo 'case: a missing pull_request event payload skips the cancelled-gate re-run and fails closed'
reset_yield_fixtures
status_list '[]'
workflow_runs "[${cancelled_full_attempt1}]"
jobs_raw 4000 "$cancelled_gate_jobs"
set_pr_fixture open "$sha"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true GITHUB_EVENT_PATH=
expect_no_gh_call 'rerun-failed-jobs'
expect_log "Not re-running cancelled full run 4000 on ${sha}: cannot verify live pull-request head"

echo 'case: an unreadable pull request endpoint skips the cancelled-gate re-run and fails closed'
reset_yield_fixtures
status_list '[]'
workflow_runs "[${cancelled_full_attempt1}]"
jobs_raw 4000 "$cancelled_gate_jobs"
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/${pr_fixture_key}.err"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
expect_no_gh_call 'rerun-failed-jobs'
expect_log 'pull-requests: read'
rm -f -- "$fixtures/${pr_fixture_key}.err"

echo 'case: a cancelled full run with a cancelled or failed lane is never re-run'
for non_green_jobs in "$cancelled_lane_jobs" "$failed_lane_jobs" "$cancelled_mid_step_jobs"; do
  reset_yield_fixtures
  status_list '[]'
  workflow_runs "[${cancelled_full_attempt1}]"
  jobs_raw 4000 "$non_green_jobs"
  run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
  expect_no_gh_call 'rerun-failed-jobs'
done

echo 'case: rerun-contract-only-siblings=false never re-runs a cancelled full run'
reset_yield_fixtures
status_list '[]'
workflow_runs "[${cancelled_full_attempt1}]"
jobs_raw 4000 "$cancelled_gate_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=false "GITHUB_EVENT_PATH=$pr_event_file"
expect_no_gh_call 'rerun-failed-jobs'

echo 'case: a 403 when re-running a cancelled full run warns and fails closed'
reset_yield_fixtures
status_list '[]'
workflow_runs "[${cancelled_full_attempt1}]"
jobs_raw 4000 "$cancelled_gate_jobs"
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/POST_repos_melodic-software_ci-workflows_actions_runs_4000_rerun-failed-jobs.err"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=720 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
expect_log "::warning::re-running cancelled full run 4000 returned HTTP 403; rerun-contract-only-siblings needs 'actions: write'"
expect_no_log 'Carried forward'
rm -f -- "$fixtures/POST_repos_melodic-software_ci-workflows_actions_runs_4000_rerun-failed-jobs.err"

echo 'case: with yield-wait-seconds=0 a cancelled attempt-1 full run is re-run once and fails closed without sleeping'
reset_yield_fixtures
status_list '[]'
workflow_runs "[${cancelled_full_attempt1}]"
jobs_raw 4000 "$cancelled_gate_jobs"
run_case 1 'skipped skipped' pass true true YIELD_TO_FULL_RUN=true YIELD_WAIT_SECONDS=0 RERUN_CONTRACT_ONLY_SIBLINGS=true "GITHUB_EVENT_PATH=$pr_event_file"
expect_calls POST_repos_melodic-software_ci-workflows_actions_runs_4000_rerun-failed-jobs 1
expect_no_sleep
expect_no_log 'Carried forward'
rm -f -- "$fixtures/${pr_fixture_key}.json"

reset_yield_fixtures

echo 'case: action.yml still wires every input this harness exercises'
action_metadata="$script_directory/action.yml"
for input_name in results treat-skipped-as contract-only same-repo status-context carry-forward-wait-seconds rerun-contract-only-siblings rerun-wait-seconds rerun-created-after rate-limit-wait-seconds record-pending yield-to-full-run yield-wait-seconds token repository sha; do
  if ! grep -qE "^  ${input_name}:" "$action_metadata"; then
    fail_case "action.yml declares no '${input_name}' input"
  fi
done
for environment_name in RESULTS TREAT_SKIPPED_AS CONTRACT_ONLY SAME_REPO STATUS_CONTEXT CARRY_FORWARD_WAIT_SECONDS RERUN_CONTRACT_ONLY_SIBLINGS RERUN_WAIT_SECONDS RERUN_CREATED_AFTER RATE_LIMIT_WAIT_SECONDS RECORD_PENDING YIELD_TO_FULL_RUN YIELD_WAIT_SECONDS GH_TOKEN REPOSITORY SHA; do
  if ! grep -qF "        ${environment_name}: " "$action_metadata"; then
    fail_case "action.yml does not pass '${environment_name}' to run.sh"
  fi
done

for input_name in rerun-contract-only-siblings record-pending yield-to-full-run; do
  input_default="$(awk -v key="  ${input_name}:" '$0 == key { found = 1; next } found && /^    default:/ { print; exit }' "$action_metadata")"
  if [[ "$input_default" != "    default: 'false'" ]]; then
    fail_case "action.yml does not default ${input_name} to 'false' (got: ${input_default})"
  fi
done

if ! grep -qF "    default: '240'" "$action_metadata"; then
  fail_case "action.yml does not default carry-forward-wait-seconds to 240"
fi

rerun_wait_default="$(awk '$0 == "  rerun-wait-seconds:" { found = 1; next } found && /^    default:/ { print; exit }' "$action_metadata")"
if [[ "$rerun_wait_default" != "    default: '90'" ]]; then
  fail_case "action.yml does not default rerun-wait-seconds to '90' (got: ${rerun_wait_default})"
fi

if ! grep -qE '^  step-name:' "$action_metadata" || ! grep -qF '        STEP_NAME: ' "$action_metadata"; then
  fail_case "action.yml does not declare and wire the step-name input"
fi
step_name_default="$(awk '$0 == "  step-name:" { found = 1; next } found && /^    default:/ { print; exit }' "$action_metadata")"
if [[ "$step_name_default" != "    default: ''" ]]; then
  fail_case "action.yml does not default step-name to '' (got: ${step_name_default})"
fi

summary_file="$temporary_directory/step-summary"
calls_post_key="POST_repos_melodic-software_ci-workflows_statuses_${sha}"

echo 'case: full mode reports its one status write as the api-calls notice and summary line'
: >"$summary_file"
run_case 0 'success success' pass '' true "GITHUB_STEP_SUMMARY=$summary_file"
expect_log '::notice title=api-calls::github-token=1 not-modified=0 graphql=0'
if ! grep -qxF 'API calls: github-token=1 not-modified=0 graphql=0' "$summary_file"; then
  fail_case 'expected the api-calls line in the step summary, got:' "$summary_file"
fi
if [[ "$(tail -n1 "$log_file")" != '::notice title=api-calls::github-token=1 not-modified=0 graphql=0' ]]; then
  fail_case 'expected the api-calls notice as the last log line' "$log_file"
fi

echo 'case: a run whose status write fails three times still reports all three writes'
printf '%s\n' 99 >"$fixtures/${calls_post_key}.fail-times"
run_case 1 'success success' pass ''
expect_log '::notice title=api-calls::github-token=3 not-modified=0 graphql=0'
rm -f -- "$fixtures/${calls_post_key}.fail-times"

echo 'case: a 304 answer counts as not-modified, not as a request'
printf 'HTTP/2.0 304 Not Modified\r\n' >"$fixtures/${calls_post_key}.headers"
run_case 0 'success success' pass ''
expect_log '::notice title=api-calls::github-token=0 not-modified=1 graphql=0'
rm -f -- "$fixtures/${calls_post_key}.headers"

echo 'case: an unwritable step summary changes neither the exit status nor the notice'
run_case 0 'success success' pass '' true "GITHUB_STEP_SUMMARY=$temporary_directory"
expect_log '::notice title=api-calls::github-token=1 not-modified=0 graphql=0'
expect_no_log 'Is a directory'

if [[ "$failures" -gt 0 ]]; then
  echo "$failures test(s) failed."
  exit 1
fi
echo 'All ci-status tests passed.'
