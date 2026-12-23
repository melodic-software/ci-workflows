#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp_dir="$(mktemp -d)"
trap 'rm -rf -- "$tmp_dir"' EXIT
summary="$tmp_dir/summary.md"
failures=0

run_case() {
  local name="$1" expected_exit="$2" outcomes="$3"
  shift 3
  : >"$summary"
  local out rc=0 expected
  out="$(env GITHUB_JOB=test GITHUB_STEP_SUMMARY="$summary" OUTCOMES="$outcomes" bash "$script_dir/run.sh" 2>&1)" || rc=$?
  if [[ "$rc" != "$expected_exit" ]]; then
    echo "FAIL $name: exit $rc, expected $expected_exit; output: $out"
    failures=$((failures + 1))
    return
  fi
  for expected in "$@"; do
    if [[ "$out$(<"$summary")" != *"$expected"* ]]; then
      echo "FAIL $name: log and summary lack '$expected': $out"
      failures=$((failures + 1))
      return
    fi
  done
  echo "ok $name"
}

run_case 'all success passes with one row per step in log and summary' 0 $'lint=success\nunit-tests=success\n' \
  'lint: success' 'unit-tests: success' 'No step failed (2 reported).' \
  $'| Step | Outcome |\n| --- | --- |\n| lint | success |\n| unit-tests | success |'
run_case 'one failure fails and names the step and the job' 1 $'lint=success\ntests=failure' \
  "::error::Job 'test': 1 of 2 steps failed: tests." '| tests | failure |'
run_case 'every failed step is named' 1 $'lint=failure\nbuild=success\ntests=failure' \
  '2 of 3 steps failed: lint, tests.'
run_case 'a failure states the fix and what is not a fix' 1 'lint=failure' \
  'Fix: open the log of each named step' 'Not a fix: dropping a step'
run_case 'skipped and cancelled pass' 0 $'lint=skipped\ntests=cancelled' \
  '| lint | skipped |' '| tests | cancelled |'
run_case 'an empty outcome is reported as skipped' 0 'lint=' '| lint | skipped |'
run_case 'indentation, blank lines and CRLF are ignored' 1 $'\n  lint=success\r\n\n  tests=failure\r\n' \
  '1 of 2 steps failed: tests.'
run_case 'a line without a separator is malformed' 2 $'lint=success\ntests' "malformed line: 'tests'"
run_case 'a line without a name is malformed' 2 '=success' "malformed line: '=success'"
run_case 'an outcome GitHub does not define is malformed' 2 'lint=failed' "malformed line: 'lint=failed'"
run_case 'a second separator is malformed' 2 'lint=failure=success' "malformed line: 'lint=failure=success'"
run_case 'a malformed line cannot inject annotation escapes' 2 'lint=a%0Ab' "malformed line: 'lint=a%250Ab'"
run_case 'a rejected input states the fix and what is not a fix' 2 'lint' \
  'Fix: correct that input in the workflow. Not a fix: deleting the line'
run_case 'an empty list is rejected' 2 '' 'names no step'

if ((failures > 0)); then
  echo "$failures case(s) failed"
  exit 1
fi
echo 'all report-step-outcomes cases passed'
