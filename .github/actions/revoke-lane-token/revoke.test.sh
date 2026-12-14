#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REVOKE_SH="$SCRIPT_DIR/revoke.sh"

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
method=GET
write_out=""
url=""
for ((i = 1; i <= $#; i++)); do
  arg="${!i}"
  case "$arg" in
    -X)
      i=$((i + 1))
      method="${!i}"
      ;;
    -w)
      i=$((i + 1))
      write_out="${!i}"
      ;;
    http://* | https://*)
      url="$arg"
      ;;
  esac
done
printf '%s\n' "$*" >>"$FAKE_ARGV_LOG"
printf '%s %s\n' "$method" "$url" >>"$FAKE_CALL_LOG"
cat >>"$FAKE_STDIN_LOG"
if [[ "$method" == DELETE ]]; then
  status="$FAKE_DELETE_STATUS"
else
  status="$FAKE_GET_STATUS"
fi
if [[ "$status" == fail ]]; then
  [[ "$write_out" != '%{http_code}' ]] || printf '000'
  echo "curl: (7) Failed to connect" >&2
  exit 7
fi
if [[ "$status" == silent ]]; then
  exit 2
fi
[[ "$write_out" != '%{http_code}' ]] || printf '%s' "$status"
EOF
chmod +x "$FAKE_BIN/curl"

TOKEN="ghs_lane_token_secret_123"
ARGV_LOG="$TMP/argv.log"
CALL_LOG="$TMP/calls.log"
STDIN_LOG="$TMP/stdin.log"
CONFIRMED="the lane token is confirmed revoked (DELETE 204, GET 401)"

run_revoke() {
  local delete_status=$1 get_status=$2 token=$3 api_url=${4-https://api.example.test}
  local -a api_env=(-u GITHUB_API_URL)
  [[ -z "$api_url" ]] || api_env=("GITHUB_API_URL=$api_url")
  : >"$ARGV_LOG"
  : >"$CALL_LOG"
  : >"$STDIN_LOG"
  set +e
  output=$(
    env "${api_env[@]}" PATH="$FAKE_BIN:$PATH" FAKE_ARGV_LOG="$ARGV_LOG" FAKE_CALL_LOG="$CALL_LOG" \
      FAKE_STDIN_LOG="$STDIN_LOG" FAKE_DELETE_STATUS="$delete_status" FAKE_GET_STATUS="$get_status" \
      LANE_TOKEN="$token" bash "$REVOKE_SH" 2>&1
  )
  rc=$?
  set -e
}

run_revoke 204 401 "$TOKEN"
assert_eq 0 "$rc" "confirmed revoke exits 0"
assert_eq "$(printf 'DELETE https://api.example.test/installation/token\nGET https://api.example.test/installation/repositories?per_page=1')" \
  "$(cat "$CALL_LOG")" "sends DELETE then GET read-back to the API base URL"
assert_eq 1 "$(grep -cxF 'DELETE /installation/token: 204; then GET /installation/repositories: 401' <<<"$output")" \
  "logs both statuses on confirmed revoke"
assert_eq 1 "$(grep -cxF "$CONFIRMED" <<<"$output")" "logs the confirmed-revoked line on 204 then 401"
assert_eq 0 "$(grep -c '::warning::' <<<"$output" || true)" "does not warn on 204 then 401"
assert_eq 0 "$(grep -cF "$TOKEN" "$ARGV_LOG" || true)" "never passes the token on curl argv"
assert_eq 0 "$(grep -cF "$TOKEN" <<<"$output" || true)" "never logs the token"
assert_eq 2 "$(grep -cxF "Authorization: Bearer $TOKEN" "$STDIN_LOG")" "sends the token as a stdin header on both calls"

run_revoke 204 200 "$TOKEN"
assert_eq 0 "$rc" "unrefused read-back exits 0"
assert_eq 1 "$(grep -cxF 'DELETE /installation/token: 204; then GET /installation/repositories: 200' <<<"$output")" \
  "logs both statuses when the read-back is not refused"
assert_eq 1 "$(grep -cxF '::warning::DELETE returned 204 but the read-back was not refused (GET 200); the lane token expires within the hour' <<<"$output")" \
  "warns that the token is not refused on 204 then 200"
assert_eq 0 "$(grep -cxF "$CONFIRMED" <<<"$output" || true)" "does not claim confirmation on 204 then 200"

run_revoke 403 200 "$TOKEN"
assert_eq 0 "$rc" "refused revoke exits 0"
assert_eq 1 "$(grep -cxF 'DELETE /installation/token: 403; then GET /installation/repositories: 200' <<<"$output")" \
  "logs both statuses when the revoke is refused"
assert_eq 1 "$(grep -cxF '::warning::the lane token was not revoked (DELETE 403); it expires within the hour' <<<"$output")" \
  "warns that the token expires within the hour on non-204"
assert_eq 0 "$(grep -cxF "$CONFIRMED" <<<"$output" || true)" "does not claim confirmation on non-204"

run_revoke fail fail "$TOKEN"
assert_eq 0 "$rc" "network failure exits 0"
assert_eq 1 "$(grep -cxF 'DELETE /installation/token: 000; then GET /installation/repositories: 000' <<<"$output")" \
  "logs 000 statuses when curl cannot connect"
assert_eq 1 "$(grep -cxF '::warning::the lane token was not revoked (DELETE 000); it expires within the hour' <<<"$output")" \
  "warns on a curl failure"

run_revoke silent silent "$TOKEN"
assert_eq 0 "$rc" "curl with no output exits 0"
assert_eq 1 "$(grep -cxF 'DELETE /installation/token: 000; then GET /installation/repositories: 000' <<<"$output")" \
  "logs 000 statuses when curl prints no status"
assert_eq 1 "$(grep -cxF '::warning::the lane token was not revoked (DELETE 000); it expires within the hour' <<<"$output")" \
  "warns when curl prints no status"

run_revoke 204 401 "$TOKEN" ""
assert_eq "$(printf 'DELETE https://api.github.com/installation/token\nGET https://api.github.com/installation/repositories?per_page=1')" \
  "$(cat "$CALL_LOG")" "defaults to the public API base URL"

run_revoke 204 401 "$TOKEN" "https://ghe.example.test/api/v3"
assert_eq "$(printf 'DELETE https://ghe.example.test/api/v3/installation/token\nGET https://ghe.example.test/api/v3/installation/repositories?per_page=1')" \
  "$(cat "$CALL_LOG")" "joins paths under a GHES API base URL"

run_revoke 204 401 ""
assert_eq 0 "$rc" "empty token exits 0"
assert_eq "" "$(cat "$CALL_LOG")" "makes no request without a token"

echo "revoke-lane-token tests: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]]
