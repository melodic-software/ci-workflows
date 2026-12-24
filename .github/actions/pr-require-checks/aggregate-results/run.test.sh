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
run_context=(
  GITHUB_SERVER_URL=https://github.com
  GITHUB_REPOSITORY=o/r
  GITHUB_RUN_ID=12
  GITHUB_RUN_ATTEMPT=2
)

run_case() {
  local name="$1" expected_exit="$2" expected_substr="$3"
  shift 3
  : >"$gh_calls"
  local out rc=0
  out="$(env -i PATH="$tmp_dir/bin:$PATH" GH_CALLS="$gh_calls" "${run_context[@]}" "$@" bash "$run_sh" 2>&1)" || rc=$?
  local calls
  calls="$(wc -l <"$gh_calls" | tr -d ' ')"
  if [[ "$rc" != "$expected_exit" ]]; then
    echo "FAIL $name: exit $rc, expected $expected_exit; output: $out"
    failures=$((failures + 1))
  elif [[ -n "$expected_substr" && "$out" != *"$expected_substr"* ]]; then
    echo "FAIL $name: output lacks '$expected_substr': $out"
    failures=$((failures + 1))
  elif [[ "$calls" == 0 ]]; then
    echo "ok $name"
  else
    echo "FAIL $name: expected 0 gh calls, saw $calls"
    failures=$((failures + 1))
  fi
}

run_case "all success passes with treat-skipped-as=fail" 0 "All jobs passed." \
  RESULTS="success success success" TREAT_SKIPPED_AS=fail

run_case "skipped passes when treat-skipped-as=pass" 0 "All jobs passed or were skipped." \
  RESULTS="success skipped success" TREAT_SKIPPED_AS=pass

run_case "skipped fails when treat-skipped-as=fail" 1 "Skipped but required: job 2 of 3." \
  RESULTS="success skipped success" TREAT_SKIPPED_AS=fail

run_case "failure fails naming job index" 1 "Failed: job 3 of 3." \
  RESULTS="success success failure" TREAT_SKIPPED_AS=pass

run_case "cancelled fails naming job index" 1 "Cancelled: job 1 of 2." \
  RESULTS="cancelled success" TREAT_SKIPPED_AS=pass

run_case "unknown result value fails closed" 1 "Not a job result: job 2 of 2 (bogus)." \
  RESULTS="success bogus" TREAT_SKIPPED_AS=pass

run_case "named jobs pass" 0 "All jobs passed or were skipped." \
  RESULTS="lint=success test=skipped" TREAT_SKIPPED_AS=pass

run_case "every failed job is named, with bare jobs by position" 1 "Failed: lint, job 3 of 4, build." \
  RESULTS="lint=failure test=success failure build=failure" TREAT_SKIPPED_AS=pass

run_case "a failure states the count, the rule and the run attempt" 1 \
  "::error::CI Status: 2 of 3 jobs did not pass. Rule: every job must succeed. Logs: https://github.com/o/r/actions/runs/12/attempts/2%0A" \
  RESULTS="lint=cancelled test=skipped build=success" TREAT_SKIPPED_AS=fail

run_case "each outcome gets its own line" 1 "Cancelled: lint. " \
  RESULTS="lint=cancelled test=skipped" TREAT_SKIPPED_AS=fail
run_case "a required skipped job is named beside a cancelled one" 1 "Skipped but required: test. " \
  RESULTS="lint=cancelled test=skipped" TREAT_SKIPPED_AS=fail

run_case "a job skipped on a refused draft asks for a ready pull request" 1 \
  "Skipped but required: test. A refused draft can skip jobs. Fix: finish the work, then mark the pull request ready for review" \
  RESULTS="lint=success test=skipped" TREAT_SKIPPED_AS=fail DRAFT_REFUSED=true
run_case "a job skipped on a ready pull request asks for its condition" 1 \
  "Skipped but required: test. The job's \`if:\` was false" \
  RESULTS="lint=success test=skipped" TREAT_SKIPPED_AS=fail DRAFT_REFUSED=false

run_case "a result that hides success after a second separator fails closed" 1 "Not a job result: lint (failure=success)." \
  RESULTS="lint=failure=success" TREAT_SKIPPED_AS=pass

run_case "an unknown result cannot inject annotation escapes" 1 "Not a job result: lint (a%250Ab)." \
  RESULTS="lint=a%0Ab" TREAT_SKIPPED_AS=pass

run_case "a job without a name fails closed" 1 "Not a job result: job 1 of 2 (=success)." \
  RESULTS="=success success" TREAT_SKIPPED_AS=pass

run_case "a failure says what is not a fix" 1 "%0ANot a fix: re-running until it passes" \
  RESULTS="lint=failure" TREAT_SKIPPED_AS=pass

run_case "a rejected input says how to fix it and what is not a fix" 1 \
  "Fix: set it to pass or fail. Not a fix: removing this step." \
  RESULTS="success" TREAT_SKIPPED_AS=maybe

run_case "empty results fails closed" 1 "results is empty" \
  RESULTS="" TREAT_SKIPPED_AS=pass

run_case "whitespace-only results fails closed" 1 "results is empty" \
  RESULTS="   " TREAT_SKIPPED_AS=pass

run_case "invalid treat-skipped-as fails closed" 1 "treat-skipped-as must be 'pass' or 'fail'" \
  RESULTS="success" TREAT_SKIPPED_AS=maybe

run_case "options-json overrides treat-skipped-as" 1 "Skipped but required: job 1 of 1." \
  RESULTS="skipped" TREAT_SKIPPED_AS=pass OPTIONS_JSON='{"treat-skipped-as":"fail"}'

run_case "options-json accepts deprecated carry-forward keys without API calls" 0 "All jobs passed." \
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
