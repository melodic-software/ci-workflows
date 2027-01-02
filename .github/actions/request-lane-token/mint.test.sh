#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MINT_SH="$SCRIPT_DIR/mint.sh"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

PASS=0
FAIL=0

assert_eq() {
  local expected=$1 actual=$2 label=$3
  if [[ "$expected" == "$actual" ]]; then
    PASS=$((PASS + 1))
  else
    echo "FAIL: $label (expected='$expected', actual='$actual')" >&2
    FAIL=$((FAIL + 1))
  fi
}

assert_contains() {
  local haystack=$1 needle=$2 label=$3
  if [[ "$haystack" == *"$needle"* ]]; then
    PASS=$((PASS + 1))
  else
    echo "FAIL: $label (missing '$needle' in '$haystack')" >&2
    FAIL=$((FAIL + 1))
  fi
}

assert_fails() {
  local label=$1
  shift
  if "$@" >/dev/null 2>&1; then
    FAIL=$((FAIL + 1))
    echo "FAIL: $label" >&2
  else
    PASS=$((PASS + 1))
  fi
}

FAKE_BIN="$TMP/bin"
mkdir -p "$FAKE_BIN"
cat >"$FAKE_BIN/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
out_file=""
header_file=""
write_out=""
data=""
method=""
url=""
printf '%s\n' "$*" >>"$FAKE_ARGV_LOG"
for ((i = 1; i <= $#; i++)); do
  arg="${!i}"
  case "$arg" in
    @-) cat >>"$FAKE_STDIN_LOG" ;;
    -o)
      i=$((i + 1))
      out_file="${!i}"
      ;;
    -D)
      i=$((i + 1))
      header_file="${!i}"
      ;;
    -w)
      i=$((i + 1))
      write_out="${!i}"
      ;;
    -X)
      i=$((i + 1))
      method="${!i}"
      ;;
    --data-binary)
      i=$((i + 1))
      data="${!i}"
      ;;
    http://*|https://*)
      url="$arg"
      ;;
  esac
done

if [[ "$method" == "DELETE" && "$url" == */installation/token ]]; then
  printf '%s\n' "$url" >>"$FAKE_REVOKE_LOG"
  [[ "$write_out" == '%{http_code}' ]] && printf '204'
  exit 0
fi

if [[ "$url" == *audience=* ]]; then
  count_file="$FAKE_STATE_DIR/oidc_calls"
  n=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))
  echo "$n" >"$count_file"
  if [[ -n "${FAKE_OIDC_FAIL_FIRST:-}" && "$n" -eq 1 ]]; then
    if [[ -n "$header_file" && -n "${FAKE_OIDC_HEADERS:-}" ]]; then
      printf '%b' "$FAKE_OIDC_HEADERS" >"$header_file"
    fi
    exit "${FAKE_OIDC_FAIL_FIRST}"
  fi
  printf '{"value":"oidc-jwt-123"}\n'
  exit 0
fi

count_file="$FAKE_STATE_DIR/broker_calls"
n=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))
echo "$n" >"$count_file"
printf '%s\n' "$data" >"${FAKE_LOG_BODY}"

if [[ -n "${FAKE_BROKER_EXIT:-}" && "$n" -le "${FAKE_BROKER_EXIT_CALLS:-9}" ]]; then
  printf '{"token":"ghs_partial"' >"$out_file"
  [[ "$write_out" == '%{http_code}' ]] && printf '000'
  exit "$FAKE_BROKER_EXIT"
fi

if [[ -n "${FAKE_BROKER_FAIL_FIRST_STATUS:-}" && "$n" -eq 1 ]]; then
  if [[ -n "$header_file" && -n "${FAKE_BROKER_FAIL_FIRST_HEADERS:-}" ]]; then
    printf '%b' "$FAKE_BROKER_FAIL_FIRST_HEADERS" >"$header_file"
  fi
  if [[ -n "$out_file" ]]; then
    printf '%s' "${FAKE_BROKER_FAIL_FIRST_BODY:-}" >"$out_file"
  fi
  [[ "$write_out" == '%{http_code}' ]] && printf '%s' "$FAKE_BROKER_FAIL_FIRST_STATUS"
  exit 0
fi

if [[ -n "$out_file" ]]; then
  default_body='{"token":"ghs_minted_xyz"}'
  printf '%s' "${FAKE_BROKER_BODY:-$default_body}" >"$out_file"
fi
if [[ "$write_out" == '%{http_code}' ]]; then
  printf '%s' "${FAKE_BROKER_STATUS:-200}"
fi
EOF
chmod +x "$FAKE_BIN/curl"

OUT="$TMP/out"
SUM="$TMP/summary"
BODY_LOG="$TMP/body.json"
STATE_DIR="$TMP/state"
mkdir -p "$STATE_DIR"
export FAKE_ARGV_LOG="$TMP/argv.log" FAKE_STDIN_LOG="$TMP/stdin.log"
export FAKE_REVOKE_LOG="$TMP/revoke.log" FAKE_STATE_DIR="$STATE_DIR"

reset_logs() {
  : >"$OUT"
  : >"$SUM"
  : >"$FAKE_ARGV_LOG"
  : >"$FAKE_STDIN_LOG"
  : >"$FAKE_REVOKE_LOG"
  rm -f "$STATE_DIR/oidc_calls" "$STATE_DIR/broker_calls"
}

run_mint() {
  reset_logs
  env PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" \
    BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="melodic-lanes-token-broker" \
    ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
    RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
    "$@" bash "$MINT_SH"
}

capture() { log=$("$@" 2>&1) || true; }

GRANT_ENV=(
  BROKER_AUDIENCE="lanes-broker" LANE="custom-maintenance" ACTIVITY="apply"
  GITHUB_REPOSITORY_ID="123456" GITHUB_API_URL="https://api.example.test"
)

reset_logs
EXISTING_TOKEN="ghs_preexisting" BROKER_URL="https://broker.example/token" BROKER_AUDIENCE="aud" \
  LANE="implement-work-item" ACTIVITY="resolve-issue" GITHUB_OUTPUT="$OUT" \
  bash "$MINT_SH"
assert_eq "" "$(cat "$OUT")" "skips when existing-token is set"

reset_logs
BROKER_URL="" BROKER_AUDIENCE="" LANE="implement-work-item" ACTIVITY="resolve-issue" GITHUB_OUTPUT="$OUT" \
  bash "$MINT_SH"
assert_eq "" "$(cat "$OUT")" "skips when broker inputs are empty by default"

reset_logs
assert_fails "require-broker=true should fail when broker-url is empty" env \
  BROKER_URL="" BROKER_AUDIENCE="" LANE="implement-work-item" ACTIVITY="resolve-issue" \
  OPTIONS_JSON='{"require-broker":true}' GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH"
assert_contains "$(cat "$OUT")" "failure-reason=lane-token-unconfigured:" "sets failure-reason when require-broker fails"

stdout=$(run_mint LANE="implement-work-item" ACTIVITY="open-pr")
assert_eq "token=ghs_minted_xyz" "$(cat "$OUT")" "writes minted token output"
assert_eq '{"lane":"implement-work-item","activity":"open-pr"}' "$(cat "$BODY_LOG")" "sends lane and activity without pr_number"
assert_eq "$(printf 'Authorization: bearer req-tok\nAuthorization: Bearer oidc-jwt-123')" "$(cat "$FAKE_STDIN_LOG")" "sends each request its authorization header on stdin"
assert_eq "2" "$(wc -l <"$FAKE_ARGV_LOG")" "makes two requests"
assert_eq "0" "$(grep -cE 'req-tok|oidc-jwt-123' "$FAKE_ARGV_LOG" || true)" "keeps both tokens out of the curl arguments"
assert_eq "1" "$(grep -c '::add-mask::oidc-jwt-123' <<<"$stdout")" "masks OIDC token"
assert_eq "1" "$(grep -c '::add-mask::ghs_minted_xyz' <<<"$stdout")" "masks minted token"

run_mint LANE="unblock-pull-request" ACTIVITY="unblock" PR_NUMBER="42" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id" >/dev/null
assert_eq '{"lane":"unblock-pull-request","activity":"unblock","pr_number":42}' "$(cat "$BODY_LOG")" "sends numeric pr_number"

grant_resp='{"token":"ghs_grant_ok","expires_at":"2026-12-21T21:00:00Z","mint_id":"999-1","effect":"pull-request-write","permissions":{"contents":"read","pull_requests":"write","issues":"read"},"lane":"custom-maintenance","activity":"apply","repository_ids":[123456],"rate_limit":{"remaining":4900,"limit":5000,"reset":1767229200}}'
stdout=$(
  run_mint "${GRANT_ENV[@]}" \
    FAKE_BROKER_BODY="$grant_resp" \
    OPTIONS_JSON='{"require-broker":true,"effect":"pull-request-write","contents":"read","pull-requests":"write","issues":"read"}'
)
assert_eq '{"lane":"custom-maintenance","activity":"apply"}' "$(cat "$BODY_LOG")" "sends lane and activity in grant broker payload"
assert_contains "$(cat "$OUT")" "token=ghs_grant_ok" "outputs token on matching grant"
assert_contains "$(cat "$OUT")" "expires-at=2026-12-21T21:00:00Z" "outputs expires-at"
assert_contains "$(cat "$OUT")" "mint-id=999-1" "outputs mint-id"
assert_contains "$stdout" "api-budget: mint lanes-app core remaining=4900 used=100 limit=5000" "emits plain api-budget mint log line"
assert_eq "0" "$(grep -c '::notice title=api-budget::' <<<"$stdout" || true)" "does not emit api-budget notice annotation"
assert_contains "$stdout" "Lane token minted: effect pull-request-write, mint 999-1, expires 2026-12-21T21:00:00Z" "logs the mint"
assert_eq "" "$(cat "$SUM")" "writes no job summary for a minted token"
assert_eq "" "$(cat "$FAKE_REVOKE_LOG")" "does not revoke on matching grant"

bad_grant_resp='{"token":"ghs_overbroad","expires_at":"2026-12-21T21:00:00Z","mint_id":"999-1","effect":"pull-request-write","permissions":{"contents":"write","pull_requests":"write","issues":"read"},"lane":"custom-maintenance","activity":"apply","repository_ids":[123456]}'
assert_fails "grant mismatch must fail closed" run_mint "${GRANT_ENV[@]}" \
  FAKE_BROKER_BODY="$bad_grant_resp" \
  OPTIONS_JSON='{"effect":"pull-request-write","contents":"read","pull-requests":"write","issues":"read"}'
assert_eq "https://api.example.test/installation/token" "$(cat "$FAKE_REVOKE_LOG")" "revokes token via DELETE /installation/token on grant mismatch"
assert_contains "$(cat "$OUT")" "failure-reason=effect-mismatch:" "sets effect-mismatch failure-reason"
assert_eq "0" "$(grep -c '^token=' "$OUT" || true)" "never outputs revoked token"

missing_mint_id_resp='{"token":"ghs_nomint","effect":"pull-request-write","permissions":{"contents":"read","pull_requests":"write","issues":"read"},"lane":"custom-maintenance","activity":"apply","repository_ids":[123456]}'
assert_fails "missing mint_id in grant mode must fail closed" run_mint "${GRANT_ENV[@]}" \
  FAKE_BROKER_BODY="$missing_mint_id_resp" \
  OPTIONS_JSON='{"effect":"pull-request-write","contents":"read","pull-requests":"write","issues":"read"}'
assert_eq "https://api.example.test/installation/token" "$(cat "$FAKE_REVOKE_LOG")" "revokes token when mint_id is missing"

repo_ids_resp='{"token":"ghs_cross_ok","expires_at":"2026-12-21T21:00:00Z","mint_id":"999-2","lane":"ad-hoc-agent","activity":"cross-repo-read","repository_ids":[202,101]}'
run_mint \
  BROKER_AUDIENCE="lanes-broker" LANE="ad-hoc-agent" ACTIVITY="cross-repo-read" \
  GITHUB_REPOSITORY_ID="123456" GITHUB_API_URL="https://api.example.test" \
  FAKE_BROKER_BODY="$repo_ids_resp" \
  OPTIONS_JSON='{"repository-ids":"101, 202"}' >/dev/null
assert_eq '{"lane":"ad-hoc-agent","activity":"cross-repo-read","repository_ids":[101,202]}' "$(cat "$BODY_LOG")" "sends numeric repository_ids array in broker payload"
assert_contains "$(cat "$OUT")" "token=ghs_cross_ok" "outputs token when granted repository_ids match requested list"
assert_eq "" "$(cat "$FAKE_REVOKE_LOG")" "does not revoke on matching repository_ids grant"

bad_repo_ids_resp='{"token":"ghs_cross_bad","expires_at":"2026-12-21T21:00:00Z","mint_id":"999-3","lane":"ad-hoc-agent","activity":"cross-repo-read","repository_ids":[101,999]}'
assert_fails "broker repository_ids mismatch must fail closed" run_mint \
  BROKER_AUDIENCE="lanes-broker" LANE="ad-hoc-agent" ACTIVITY="cross-repo-read" \
  GITHUB_REPOSITORY_ID="123456" GITHUB_API_URL="https://api.example.test" \
  FAKE_BROKER_BODY="$bad_repo_ids_resp" \
  OPTIONS_JSON='{"repository-ids":"101,202"}'
assert_eq "https://api.example.test/installation/token" "$(cat "$FAKE_REVOKE_LOG")" "revokes token when granted repository_ids mismatch"
assert_eq "0" "$(grep -c '^token=' "$OUT" || true)" "never outputs revoked cross-repo token"

omitted_repo_ids_resp='{"token":"ghs_cross_omitted","lane":"ad-hoc-agent","activity":"cross-repo-read"}'
assert_fails "broker omitting repository_ids for explicit request must fail closed" run_mint \
  BROKER_AUDIENCE="lanes-broker" LANE="ad-hoc-agent" ACTIVITY="cross-repo-read" \
  GITHUB_REPOSITORY_ID="123456" GITHUB_API_URL="https://api.example.test" \
  FAKE_BROKER_BODY="$omitted_repo_ids_resp" \
  OPTIONS_JSON='{"repository-ids":"101,202"}'
assert_eq "https://api.example.test/installation/token" "$(cat "$FAKE_REVOKE_LOG")" "revokes token when broker omits repository_ids"

assert_fails "invalid repository-ids entry must fail closed" run_mint \
  LANE="ad-hoc-agent" ACTIVITY="cross-repo-read" \
  OPTIONS_JSON='{"repository-ids":"101,abc"}'

assert_fails "more than 20 repository-ids must fail closed" run_mint \
  LANE="ad-hoc-agent" ACTIVITY="cross-repo-read" \
  OPTIONS_JSON='{"repository-ids":"1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21"}'

run_mint \
  FAKE_OIDC_FAIL_FIRST="22" FAKE_OIDC_HEADERS="HTTP/2 503\r\nRetry-After: 0\r\n\r\n" \
  RETRY_BACKOFF_CSV="0,0" RETRY_BUDGET_SECONDS="60" \
  BROKER_AUDIENCE="lanes-broker" LANE="implement-work-item" ACTIVITY="open-pr" >/dev/null
assert_eq "2" "$(cat "$STATE_DIR/oidc_calls")" "retries transient OIDC 503 once and succeeds"
assert_eq "token=ghs_minted_xyz" "$(cat "$OUT")" "outputs token after OIDC retry"

run_mint \
  FAKE_BROKER_FAIL_FIRST_STATUS="503" FAKE_BROKER_FAIL_FIRST_BODY='{"reason":"github-rate-limited","limit":"primary","resource":"core"}' \
  FAKE_BROKER_FAIL_FIRST_HEADERS="HTTP/2 503\r\nRetry-After: 0\r\n\r\n" \
  RETRY_BACKOFF_CSV="0,0" RETRY_JITTER_MAX="0" RETRY_BUDGET_SECONDS="60" \
  BROKER_AUDIENCE="lanes-broker" LANE="implement-work-item" ACTIVITY="open-pr" >/dev/null
assert_eq "2" "$(cat "$STATE_DIR/broker_calls")" "retries broker 503 github-rate-limited within budget"
assert_eq "token=ghs_minted_xyz" "$(cat "$OUT")" "outputs token after broker 503 retry"

assert_fails "Retry-After exceeding 60s budget must fail closed without retrying" run_mint \
  FAKE_BROKER_FAIL_FIRST_STATUS="503" FAKE_BROKER_FAIL_FIRST_BODY='{"reason":"github-rate-limited","limit":"primary","resource":"core"}' \
  FAKE_BROKER_FAIL_FIRST_HEADERS="HTTP/2 503\r\nRetry-After: 120\r\n\r\n" \
  RETRY_BACKOFF_CSV="0,0" RETRY_BUDGET_SECONDS="60" \
  BROKER_AUDIENCE="lanes-broker" LANE="implement-work-item" ACTIVITY="open-pr"
assert_eq "1" "$(cat "$STATE_DIR/broker_calls")" "does not retry when Retry-After exceeds 60s budget"
assert_contains "$(cat "$OUT")" "past the 1-minute retry budget" "records budget exhaustion in failure-reason"

LOST_ENV=(RETRY_BACKOFF_CSV="0,0" LANE="implement-work-item" ACTIVITY="open-pr")
for code in 6 7 16 18 28 35 52 55 56 92; do
  capture run_mint "${LOST_ENV[@]}" FAKE_BROKER_EXIT="$code" FAKE_BROKER_EXIT_CALLS=1
  assert_eq "2 2" "$(cat "$STATE_DIR/oidc_calls") $(cat "$STATE_DIR/broker_calls")" "retries curl exit $code with a fresh OIDC token"
  assert_eq "token=ghs_minted_xyz" "$(cat "$OUT")" "outputs token after curl exit $code"
done

for code in 3 60; do
  capture run_mint "${LOST_ENV[@]}" FAKE_BROKER_EXIT="$code"
  assert_contains "$log" "::error::broker-unreachable: the lanes token broker gave no response (curl exit $code) on attempt 1 of 3" "reports curl exit $code at once"
done

capture run_mint "${LOST_ENV[@]}" RETRY_BUDGET_SECONDS="-1" FAKE_BROKER_EXIT=28
assert_contains "$log" "(curl exit 28) on attempt 1 of 3" "does not retry a lost answer past the retry budget"

capture run_mint "${LOST_ENV[@]}" FAKE_BROKER_EXIT=28
assert_eq "::add-mask::oidc-jwt-123
::warning::lane-token-retry: the broker gave no answer (curl exit 28); retry 1 of 2 in 0s
::add-mask::oidc-jwt-123
::warning::lane-token-retry: the broker gave no answer (curl exit 28); retry 2 of 2 in 0s
::add-mask::oidc-jwt-123
::error::broker-unreachable: the lanes token broker gave no response (curl exit 28) on attempt 3 of 3" "$log" "logs only masks, retries and attempts when no call is answered"

capture run_mint "${LOST_ENV[@]}" FAKE_BROKER_EXIT=28 FAKE_BROKER_EXIT_CALLS=1 \
  FAKE_BROKER_STATUS="503" FAKE_BROKER_BODY='{"reason":"mint-unavailable","detail":"already reserved","token":"ghs_secret"}'
assert_eq "::add-mask::oidc-jwt-123
::warning::lane-token-retry: the broker gave no answer (curl exit 28); retry 1 of 2 in 0s
::add-mask::oidc-jwt-123
::error::lane-token-denied: Broker refused implement-work-item/open-pr token (HTTP 503, reason: mint-unavailable): already reserved; final: the broker had reserved this job's one mint, so no retry can mint it; if the earlier call that got no answer used up this job's one token, rerunning the job helps" "$log" "explains a refusal after a lost answer"

capture run_mint "${LOST_ENV[@]}" FAKE_BROKER_EXIT=28 FAKE_BROKER_EXIT_CALLS=1 \
  FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY='{}'
unknown_refusal="::error::lane-token-denied: Broker refused implement-work-item/open-pr token (HTTP 403, reason: unknown)"
assert_eq "$unknown_refusal; if the earlier call that got no answer used up this job's one token, rerunning the job helps" "$(tail -n 1 <<<"$log")" "words the hint as a condition for an unknown refusal after a timeout"

for code in 6 7 35; do
  capture run_mint "${LOST_ENV[@]}" FAKE_BROKER_EXIT="$code" FAKE_BROKER_EXIT_CALLS=1 \
    FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY='{}'
  assert_eq "$unknown_refusal" "$(tail -n 1 <<<"$log")" "gives no rerun hint after curl exit $code, which never reached the broker"
done

for refusal in "403 bot-actor" "403 kill-switch" "403 pr-not-eligible" "503 github-unavailable" "503 github-rate-limited"; do
  read -r status reason <<<"$refusal"
  capture run_mint "${LOST_ENV[@]}" RETRY_BUDGET_SECONDS=0 FAKE_BROKER_EXIT=28 FAKE_BROKER_EXIT_CALLS=1 \
    FAKE_BROKER_STATUS="$status" FAKE_BROKER_BODY="{\"reason\":\"$reason\"}"
  assert_eq "1 0" "$(grep -c "token (HTTP $status, reason: $reason)" <<<"$log" || true) $(grep -c 'earlier call' <<<"$log" || true)" "gives no rerun hint for a $reason refusal after a timeout"
done

capture run_mint "${GRANT_ENV[@]}" RETRY_BACKOFF_CSV="0,0" \
  FAKE_BROKER_EXIT=28 FAKE_BROKER_EXIT_CALLS=2 FAKE_BROKER_BODY="$bad_grant_resp" \
  OPTIONS_JSON='{"effect":"pull-request-write","contents":"read","pull-requests":"write","issues":"read"}'
retry_budget=60
longest=$(awk -v s="$retry_budget" '{ for (i = 1; i < NF; i++) if ($i == "--max-time") s += $(i + 1) } END { print s }' "$FAKE_ARGV_LOG")
shortest_job=$(grep -lr '/request-lane-token$' "$SCRIPT_DIR/../../workflows" | xargs grep -hE '^    timeout-minutes: [0-9]+$' | awk '{ print $2 * 60 }' | sort -n | head -n 1)
assert_eq "270 of 300 seconds" "$longest of $shortest_job seconds" "fits the longest duration into the shortest job timeout"

assert_fails "non-200 should fail closed" run_mint \
  FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY='{"reason":"bot-actor"}' \
  LANE="implement-work-item" ACTIVITY="resolve-issue"
assert_eq "0" "$(grep -c '^token=' "$OUT" || true)" "writes no token on 403"
assert_eq "1" "$(grep -c 'reason: bot-actor' "$SUM")" "logs denial reason to step summary"

run_mint \
  FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY='{"reason":"kill-switch"}' \
  OPTIONS_JSON='{"kill-switch-ok":true}' \
  LANE="merge-pull-request" ACTIVITY="merge" >/dev/null
assert_eq "$(printf 'skip-status=skipped-kill-switch\nskip-reason=kill-switch')" "$(cat "$OUT")" "skips cleanly on 403 kill-switch via options-json kill-switch-ok"
assert_eq "1" "$(grep -c 'HTTP 403, reason: kill-switch' "$SUM")" "logs kill-switch skip to step summary"

assert_fails "403 kill-switch without opt-in should fail closed" run_mint \
  FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY='{"reason":"kill-switch"}' \
  LANE="implement-work-item" ACTIVITY="resolve-issue"
assert_eq "0" "$(grep -c '^token=' "$OUT" || true)" "writes no token on opt-out 403 kill-switch"

run_mint \
  FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY='{"reason":"pr-not-eligible","detail":"pull request 42 is not open"}' \
  PR_NUMBER="42" OPTIONS_JSON='{"closed-pr-ok":true}' \
  LANE="review-pull-request" ACTIVITY="review-pull-request" >/dev/null
assert_eq "$(printf 'skip-status=skipped-pr-closed\nskip-reason=pr-not-open')" "$(cat "$OUT")" "skips cleanly on 403 pr-not-eligible when PR closed and closed-pr-ok is true"
assert_eq "0" "$(grep -c '^token=' "$OUT" || true)" "writes no token on closed-PR skip"
assert_eq "1" "$(grep -c 'PR #42 is no longer open' "$SUM")" "logs closed-PR skip to step summary"

assert_fails "403 pr-not-eligible closed PR without opt-in should fail closed" run_mint \
  FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY='{"reason":"pr-not-eligible","detail":"pull request 42 is not open"}' \
  PR_NUMBER="42" \
  LANE="review-pull-request" ACTIVITY="review-pull-request"

other_base='{"reason":"pr-not-eligible","detail":"pull request 42 does not target main"}'
run_mint \
  FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY="$other_base" \
  PR_NUMBER="42" OPTIONS_JSON='{"other-base-ok":true}' \
  LANE="unblock-pull-request" ACTIVITY="unblock" >/dev/null
assert_eq "$(printf 'skip-status=skipped-pr-other-base\nskip-reason=pr-other-base')" "$(cat "$OUT")" "skips cleanly when the PR targets another branch and other-base-ok is true"
assert_eq "1" "$(grep -c 'PR #42 does not target main' "$SUM")" "logs the other-base skip to step summary"
assert_fails "other-base-ok must not accept a closed PR" run_mint \
  FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY='{"reason":"pr-not-eligible","detail":"pull request 42 is not open"}' \
  PR_NUMBER="42" OPTIONS_JSON='{"other-base-ok":true}' \
  LANE="unblock-pull-request" ACTIVITY="unblock"
assert_fails "invalid other-base-ok value must fail closed" run_mint \
  PR_NUMBER="42" OPTIONS_JSON='{"other-base-ok":"maybe"}' \
  LANE="unblock-pull-request" ACTIVITY="unblock"

for non_closed_detail in \
  "pull request 42 does not exist" \
  "pull request 42 is not from a branch of this repository" \
  "pull request 42 does not target main" \
  "pull request 999 is not open" \
  ""; do
  assert_fails "403 pr-not-eligible with non-matching detail (${non_closed_detail:-empty}) must fail closed even with closed-pr-ok" run_mint \
    FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY="{\"reason\":\"pr-not-eligible\",\"detail\":\"${non_closed_detail}\"}" \
    PR_NUMBER="42" OPTIONS_JSON='{"closed-pr-ok":true}' \
    LANE="review-pull-request" ACTIVITY="review-pull-request"
done

assert_fails "403 pr-not-eligible without PR_NUMBER must fail closed even with closed-pr-ok" run_mint \
  FAKE_BROKER_STATUS="403" FAKE_BROKER_BODY='{"reason":"pr-not-eligible","detail":"pull request  is not open"}' \
  OPTIONS_JSON='{"closed-pr-ok":true}' \
  LANE="review-pull-request" ACTIVITY="review-pull-request"

assert_fails "invalid closed-pr-ok value must fail closed" run_mint \
  PR_NUMBER="42" OPTIONS_JSON='{"closed-pr-ok":"maybe"}' \
  LANE="review-pull-request" ACTIVITY="review-pull-request"

for bad_case in "http://broker.example/token|42|{}" "https://broker.example/token|abc|{}" "https://broker.example/token||{\"release\":\"1.2.3\"}" "https://broker.example/token||{\"unknown\":1}"; do
  IFS='|' read -r bad_url bad_pr bad_opts <<<"$bad_case"
  reset_logs
  assert_fails "invalid input ($bad_case) should fail closed" env \
    BROKER_URL="$bad_url" BROKER_AUDIENCE="aud" LANE="implement-work-item" ACTIVITY="open-pr" \
    PR_NUMBER="$bad_pr" OPTIONS_JSON="$bad_opts" ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id" \
    ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" GITHUB_OUTPUT="$OUT" \
    bash "$MINT_SH"
done

echo "mint-lane-token tests: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]]
