#!/usr/bin/env bash
set -euo pipefail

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
if BROKER_URL="" BROKER_AUDIENCE="" LANE="implement-work-item" ACTIVITY="resolve-issue" \
  OPTIONS_JSON='{"require-broker":true}' GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null 2>&1; then
  FAIL=$((FAIL + 1))
  echo "FAIL: require-broker=true should fail when broker-url is empty" >&2
else
  PASS=$((PASS + 1))
fi
assert_contains "$(cat "$OUT")" "failure-reason=lane-token-unconfigured:" "sets failure-reason when require-broker fails"

reset_logs
stdout=$(
  PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" \
    BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="melodic-lanes-token-broker" \
    LANE="implement-work-item" ACTIVITY="open-pr" \
    ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
    RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
    bash "$MINT_SH"
)
assert_eq "token=ghs_minted_xyz" "$(cat "$OUT")" "writes minted token output"
assert_eq '{"lane":"implement-work-item","activity":"open-pr"}' "$(cat "$BODY_LOG")" "sends lane and activity without pr_number"
assert_eq "$(printf 'Authorization: bearer req-tok\nAuthorization: Bearer oidc-jwt-123')" "$(cat "$FAKE_STDIN_LOG")" "sends each request its authorization header on stdin"
assert_eq "2" "$(wc -l <"$FAKE_ARGV_LOG")" "makes two requests"
assert_eq "0" "$(grep -cE 'req-tok|oidc-jwt-123' "$FAKE_ARGV_LOG" || true)" "keeps both tokens out of the curl arguments"
assert_eq "1" "$(grep -c '::add-mask::oidc-jwt-123' <<<"$stdout")" "masks OIDC token"
assert_eq "1" "$(grep -c '::add-mask::ghs_minted_xyz' <<<"$stdout")" "masks minted token"

reset_logs
PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="melodic-lanes-token-broker" \
  LANE="unblock-pull-request" ACTIVITY="unblock" PR_NUMBER="42" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null
assert_eq '{"lane":"unblock-pull-request","activity":"unblock","pr_number":42}' "$(cat "$BODY_LOG")" "sends numeric pr_number"

reset_logs
grant_resp='{"token":"ghs_grant_ok","expires_at":"2026-12-21T21:00:00Z","mint_id":"999-1","effect":"pull-request-write","permissions":{"contents":"read","pull_requests":"write","issues":"read"},"lane":"upstream-apply-changelog","activity":"apply","repository_ids":[123456],"rate_limit":{"remaining":4900,"limit":5000,"reset":1767229200}}'
stdout=$(
  PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" FAKE_BROKER_BODY="$grant_resp" \
    BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="lanes-broker" \
    LANE="upstream-apply-changelog" ACTIVITY="apply" \
    OPTIONS_JSON='{"require-broker":true,"release":"1.2.3","effect":"pull-request-write","contents":"read","pull-requests":"write","issues":"read"}' \
    GITHUB_REPOSITORY_ID="123456" GITHUB_API_URL="https://api.example.test" \
    ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
    RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
    bash "$MINT_SH"
)
assert_eq '{"lane":"upstream-apply-changelog","activity":"apply","release":"1.2.3"}' "$(cat "$BODY_LOG")" "sends release in broker payload"
assert_contains "$(cat "$OUT")" "token=ghs_grant_ok" "outputs token on matching grant"
assert_contains "$(cat "$OUT")" "expires-at=2026-12-21T21:00:00Z" "outputs expires-at"
assert_contains "$(cat "$OUT")" "mint-id=999-1" "outputs mint-id"
assert_contains "$stdout" "api-budget: mint lanes-app core remaining=4900 used=100 limit=5000" "emits plain api-budget mint log line"
assert_eq "0" "$(grep -c '::notice title=api-budget::' <<<"$stdout" || true)" "does not emit api-budget notice annotation"
assert_eq "" "$(cat "$FAKE_REVOKE_LOG")" "does not revoke on matching grant"

reset_logs
bad_grant_resp='{"token":"ghs_overbroad","expires_at":"2026-12-21T21:00:00Z","mint_id":"999-1","effect":"pull-request-write","permissions":{"contents":"write","pull_requests":"write","issues":"read"},"lane":"upstream-apply-changelog","activity":"apply","repository_ids":[123456]}'
if PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" FAKE_BROKER_BODY="$bad_grant_resp" \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="lanes-broker" \
  LANE="upstream-apply-changelog" ACTIVITY="apply" \
  OPTIONS_JSON='{"effect":"pull-request-write","contents":"read","pull-requests":"write","issues":"read"}' \
  GITHUB_REPOSITORY_ID="123456" GITHUB_API_URL="https://api.example.test" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null 2>&1; then
  FAIL=$((FAIL + 1))
  echo "FAIL: grant mismatch must fail closed" >&2
else
  PASS=$((PASS + 1))
fi
assert_eq "https://api.example.test/installation/token" "$(cat "$FAKE_REVOKE_LOG")" "revokes token via DELETE /installation/token on grant mismatch"
assert_contains "$(cat "$OUT")" "failure-reason=effect-mismatch:" "sets effect-mismatch failure-reason"
assert_eq "0" "$(grep -c '^token=' "$OUT" || true)" "never outputs revoked token"

reset_logs
missing_mint_id_resp='{"token":"ghs_nomint","effect":"pull-request-write","permissions":{"contents":"read","pull_requests":"write","issues":"read"},"lane":"upstream-apply-changelog","activity":"apply","repository_ids":[123456]}'
if PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" FAKE_BROKER_BODY="$missing_mint_id_resp" \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="lanes-broker" \
  LANE="upstream-apply-changelog" ACTIVITY="apply" \
  OPTIONS_JSON='{"effect":"pull-request-write","contents":"read","pull-requests":"write","issues":"read"}' \
  GITHUB_REPOSITORY_ID="123456" GITHUB_API_URL="https://api.example.test" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null 2>&1; then
  FAIL=$((FAIL + 1))
  echo "FAIL: missing mint_id in grant mode must fail closed" >&2
else
  PASS=$((PASS + 1))
fi
assert_eq "https://api.example.test/installation/token" "$(cat "$FAKE_REVOKE_LOG")" "revokes token when mint_id is missing"

reset_logs
PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" \
  FAKE_OIDC_FAIL_FIRST="22" FAKE_OIDC_HEADERS="HTTP/2 503\r\nRetry-After: 0\r\n\r\n" \
  RETRY_BACKOFF_CSV="0,0" RETRY_BUDGET_SECONDS="60" \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="lanes-broker" \
  LANE="implement-work-item" ACTIVITY="open-pr" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null
assert_eq "2" "$(cat "$STATE_DIR/oidc_calls")" "retries transient OIDC 503 once and succeeds"
assert_eq "token=ghs_minted_xyz" "$(cat "$OUT")" "outputs token after OIDC retry"

reset_logs
PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" \
  FAKE_BROKER_FAIL_FIRST_STATUS="503" FAKE_BROKER_FAIL_FIRST_BODY='{"reason":"github-rate-limited","limit":"primary","resource":"core"}' \
  FAKE_BROKER_FAIL_FIRST_HEADERS="HTTP/2 503\r\nRetry-After: 0\r\n\r\n" \
  RETRY_BACKOFF_CSV="0,0" RETRY_JITTER_MAX="0" RETRY_BUDGET_SECONDS="60" \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="lanes-broker" \
  LANE="implement-work-item" ACTIVITY="open-pr" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null
assert_eq "2" "$(cat "$STATE_DIR/broker_calls")" "retries broker 503 github-rate-limited within budget"
assert_eq "token=ghs_minted_xyz" "$(cat "$OUT")" "outputs token after broker 503 retry"

reset_logs
if PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" \
  FAKE_BROKER_FAIL_FIRST_STATUS="503" FAKE_BROKER_FAIL_FIRST_BODY='{"reason":"github-rate-limited","limit":"primary","resource":"core"}' \
  FAKE_BROKER_FAIL_FIRST_HEADERS="HTTP/2 503\r\nRetry-After: 120\r\n\r\n" \
  RETRY_BACKOFF_CSV="0,0" RETRY_BUDGET_SECONDS="60" \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="lanes-broker" \
  LANE="implement-work-item" ACTIVITY="open-pr" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null 2>&1; then
  FAIL=$((FAIL + 1))
  echo "FAIL: Retry-After exceeding 60s budget must fail closed without retrying" >&2
else
  PASS=$((PASS + 1))
fi
assert_eq "1" "$(cat "$STATE_DIR/broker_calls")" "does not retry when Retry-After exceeds 60s budget"
assert_contains "$(cat "$OUT")" "past the 1-minute retry budget" "records budget exhaustion in failure-reason"

reset_logs
if PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" FAKE_BROKER_STATUS="403" \
  FAKE_BROKER_BODY='{"reason":"bot-actor"}' \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="melodic-lanes-token-broker" \
  LANE="implement-work-item" ACTIVITY="resolve-issue" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null 2>&1; then
  FAIL=$((FAIL + 1))
  echo "FAIL: non-200 should fail closed" >&2
else
  PASS=$((PASS + 1))
fi
assert_eq "0" "$(grep -c '^token=' "$OUT" || true)" "writes no token on 403"
assert_eq "1" "$(grep -c 'reason: bot-actor' "$SUM")" "logs denial reason to step summary"

reset_logs
PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" FAKE_BROKER_STATUS="403" \
  FAKE_BROKER_BODY='{"reason":"kill-switch"}' \
  OPTIONS_JSON='{"kill-switch-ok":true}' \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="melodic-lanes-token-broker" \
  LANE="merge-pull-request" ACTIVITY="merge" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null
assert_eq "$(printf 'skip-status=skipped-kill-switch\nskip-reason=kill-switch')" "$(cat "$OUT")" "skips cleanly on 403 kill-switch via options-json kill-switch-ok"
assert_eq "1" "$(grep -c 'HTTP 403, reason: kill-switch' "$SUM")" "logs kill-switch skip to step summary"

reset_logs
if PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" FAKE_BROKER_STATUS="403" \
  FAKE_BROKER_BODY='{"reason":"kill-switch"}' \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="melodic-lanes-token-broker" \
  LANE="implement-work-item" ACTIVITY="resolve-issue" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null 2>&1; then
  FAIL=$((FAIL + 1))
  echo "FAIL: 403 kill-switch without opt-in should fail closed" >&2
else
  PASS=$((PASS + 1))
fi
assert_eq "0" "$(grep -c '^token=' "$OUT" || true)" "writes no token on opt-out 403 kill-switch"

for bad_case in "http://broker.example/token|42|{}" "https://broker.example/token|abc|{}" "https://broker.example/token||{\"release\":\"v1.0\"}" "https://broker.example/token||{\"unknown\":1}"; do
  IFS='|' read -r bad_url bad_pr bad_opts <<<"$bad_case"
  reset_logs
  if BROKER_URL="$bad_url" BROKER_AUDIENCE="aud" LANE="implement-work-item" ACTIVITY="open-pr" \
    PR_NUMBER="$bad_pr" OPTIONS_JSON="$bad_opts" ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id" \
    ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" GITHUB_OUTPUT="$OUT" \
    bash "$MINT_SH" >/dev/null 2>&1; then
    FAIL=$((FAIL + 1))
    echo "FAIL: invalid input ($bad_case) should fail closed" >&2
  else
    PASS=$((PASS + 1))
  fi
done

echo "mint-lane-token tests: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]]
