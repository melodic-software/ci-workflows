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

FAKE_BIN="$TMP/bin"
mkdir -p "$FAKE_BIN"
cat >"$FAKE_BIN/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
out_file=""
write_out=""
data=""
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
    -w)
      i=$((i + 1))
      write_out="${!i}"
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
if [[ "$url" == *audience=* ]]; then
  printf '{"value":"oidc-jwt-123"}\n'
  exit 0
fi
printf '%s\n' "$data" >"${FAKE_LOG_BODY}"
if [[ -n "$out_file" ]]; then
  printf '%s' "${FAKE_BROKER_BODY:-{\"token\":\"ghs_minted_xyz\"}}" >"$out_file"
fi
if [[ "$write_out" == '%{http_code}' ]]; then
  printf '%s' "${FAKE_BROKER_STATUS:-200}"
fi
EOF
chmod +x "$FAKE_BIN/curl"

OUT="$TMP/out"
SUM="$TMP/summary"
BODY_LOG="$TMP/body.json"
export FAKE_ARGV_LOG="$TMP/argv.log" FAKE_STDIN_LOG="$TMP/stdin.log"

: >"$OUT"
EXISTING_TOKEN="ghs_preexisting" BROKER_URL="https://broker.example/token" BROKER_AUDIENCE="aud" \
  LANE="implement-work-item" ACTIVITY="resolve-issue" GITHUB_OUTPUT="$OUT" \
  bash "$MINT_SH"
assert_eq "" "$(cat "$OUT")" "skips when existing-token is set"

: >"$OUT"
BROKER_URL="" BROKER_AUDIENCE="" LANE="implement-work-item" ACTIVITY="resolve-issue" GITHUB_OUTPUT="$OUT" \
  bash "$MINT_SH"
assert_eq "" "$(cat "$OUT")" "skips when broker inputs are empty"

: >"$OUT"
: >"$SUM"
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

: >"$OUT"
PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="melodic-lanes-token-broker" \
  LANE="unblock-pull-request" ACTIVITY="unblock" PR_NUMBER="42" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null
assert_eq '{"lane":"unblock-pull-request","activity":"unblock","pr_number":42}' "$(cat "$BODY_LOG")" "sends numeric pr_number"

: >"$OUT"
: >"$SUM"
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
assert_eq "" "$(cat "$OUT")" "writes no token on 403"
assert_eq "1" "$(grep -c 'reason: bot-actor' "$SUM")" "logs denial reason to step summary"

: >"$OUT"
: >"$SUM"
PATH="$FAKE_BIN:$PATH" FAKE_LOG_BODY="$BODY_LOG" FAKE_BROKER_STATUS="403" \
  FAKE_BROKER_BODY='{"reason":"kill-switch"}' \
  ALLOW_KILL_SWITCH_SKIP="true" \
  BROKER_URL="https://broker.example/api/token" BROKER_AUDIENCE="melodic-lanes-token-broker" \
  LANE="merge-pull-request" ACTIVITY="merge" \
  ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-tok" \
  RUNNER_TEMP="$TMP" GITHUB_OUTPUT="$OUT" GITHUB_STEP_SUMMARY="$SUM" \
  bash "$MINT_SH" >/dev/null
assert_eq "$(printf 'skip-status=skipped-kill-switch\nskip-reason=kill-switch')" "$(cat "$OUT")" "skips cleanly on 403 kill-switch when opted in"
assert_eq "1" "$(grep -c 'HTTP 403, reason: kill-switch' "$SUM")" "logs kill-switch skip to step summary"

: >"$OUT"
: >"$SUM"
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
assert_eq "" "$(cat "$OUT")" "writes no output on opt-out 403 kill-switch"

for bad_case in "http://broker.example/token|42" "https://broker.example/token|abc"; do
  IFS='|' read -r bad_url bad_pr <<<"$bad_case"
  if BROKER_URL="$bad_url" BROKER_AUDIENCE="aud" LANE="implement-work-item" ACTIVITY="open-pr" \
    PR_NUMBER="$bad_pr" ACTIONS_ID_TOKEN_REQUEST_URL="https://oidc.example/id" \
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
