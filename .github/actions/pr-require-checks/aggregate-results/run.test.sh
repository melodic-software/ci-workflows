#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
run_sh="$script_dir/run.sh"
tmp_dir="$(mktemp -d)"
trap 'rm -rf -- "$tmp_dir"' EXIT

gh_calls="$tmp_dir/gh-calls.log"
mkdir -p "$tmp_dir/bin"
cat >"$tmp_dir/bin/gh" <<'SHIM'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_CALLS"
exit 99
SHIM
chmod +x "$tmp_dir/bin/gh"

failures=0

run_case() {
  local name="$1" expected_exit="$2" expected_substr="$3"
  shift 3
  : >"$gh_calls"
  local out rc=0
  out="$(env -i PATH="$tmp_dir/bin:$PATH" GH_CALLS="$gh_calls" "$@" bash "$run_sh" 2>&1)" || rc=$?
  local calls
  calls="$(wc -l <"$gh_calls" | tr -d ' ')"
  if [[ "$rc" != "$expected_exit" ]]; then
    echo "FAIL $name: exit $rc, expected $expected_exit; output: $out"
    failures=$((failures + 1))
  elif [[ -n "$expected_substr" && "$out" != *"$expected_substr"* ]]; then
    echo "FAIL $name: output lacks '$expected_substr': $out"
    failures=$((failures + 1))
  elif [[ "$calls" != 0 ]]; then
    echo "FAIL $name: expected 0 gh calls, saw $calls"
    failures=$((failures + 1))
  else
    echo "ok $name"
  fi
}

run_case "all success passes with treat-skipped-as=fail" 0 "All lanes passed." \
  RESULTS="success success success" TREAT_SKIPPED_AS=fail

run_case "skipped passes when treat-skipped-as=pass" 0 "All lanes passed or were skipped." \
  RESULTS="success skipped success" TREAT_SKIPPED_AS=pass

run_case "skipped fails when treat-skipped-as=fail" 1 "lane 2 of 3, result: skipped" \
  RESULTS="success skipped success" TREAT_SKIPPED_AS=fail

run_case "failure fails naming lane index" 1 "lane 3 of 3, result: failure" \
  RESULTS="success success failure" TREAT_SKIPPED_AS=pass

run_case "cancelled fails naming lane index" 1 "lane 1 of 2, result: cancelled" \
  RESULTS="cancelled success" TREAT_SKIPPED_AS=pass

run_case "unknown result value fails closed" 1 "lane 2 of 2, result: bogus" \
  RESULTS="success bogus" TREAT_SKIPPED_AS=pass

run_case "empty results fails closed" 1 "results is required." \
  RESULTS="" TREAT_SKIPPED_AS=pass

run_case "whitespace-only results fails closed" 1 "results is required." \
  RESULTS="   " TREAT_SKIPPED_AS=pass

run_case "invalid treat-skipped-as fails closed" 1 "treat-skipped-as must be 'pass' or 'fail'" \
  RESULTS="success" TREAT_SKIPPED_AS=maybe

run_case "options-json overrides treat-skipped-as" 1 "lane 1 of 1, result: skipped" \
  RESULTS="skipped" TREAT_SKIPPED_AS=pass OPTIONS_JSON='{"treat-skipped-as":"fail"}'

run_case "options-json accepts deprecated carry-forward keys without API calls" 0 "All lanes passed." \
  RESULTS="success" TREAT_SKIPPED_AS=fail \
  OPTIONS_JSON='{"contract-only":true,"same-repo":true,"carry-forward-wait-seconds":"0","yield-wait-seconds":"0","step-name":"Aggregate lane results","alias-jobs":"Legacy"}'

run_case "record-pending true exits 0 as retired no-op" 0 "record-pending is retired" \
  RESULTS="" TREAT_SKIPPED_AS=fail OPTIONS_JSON='{"record-pending":true}'

run_case "invalid record-pending value fails closed" 1 "record-pending must be 'true' or 'false'" \
  RESULTS="success" TREAT_SKIPPED_AS=fail OPTIONS_JSON='{"record-pending":"yes"}'

run_case "malformed options-json fails closed" 1 "options-json must be a JSON object" \
  RESULTS="success" TREAT_SKIPPED_AS=pass OPTIONS_JSON='{bad'

run_case "unknown options-json key fails closed" 1 "unsupported key(s): bogus-key" \
  RESULTS="success" TREAT_SKIPPED_AS=pass OPTIONS_JSON='{"bogus-key":true}'

if [[ "$failures" -gt 0 ]]; then
  echo "$failures case(s) failed"
  exit 1
fi
echo "all aggregate-results cases passed"
