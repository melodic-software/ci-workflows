#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

failures=0
shim_directory="$temporary_directory/bin"
gh_log="$temporary_directory/gh-calls.log"
mkdir -p "$shim_directory"

cat >"$shim_directory/gh" <<'SHIM'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
if [[ -n "${GH_FAIL:-}" ]]; then
  echo "gh: HTTP 502" >&2
  exit 1
fi
printf '%s\n' "$LIVE_DRAFT"
SHIM
chmod +x "$shim_directory/gh"

run_case() {
  local name="$1" expected_exit="$2" expected_output="$3" expected_calls="$4"
  shift 4
  : >"$gh_log"
  local output exit_code=0
  output="$(env -i PATH="$shim_directory:$PATH" GH_LOG="$gh_log" \
    PR_URL=https://api.github.com/repos/o/r/pulls/7 GH_TOKEN=token "$@" \
    bash "$script_directory/draft.sh" 2>&1)" || exit_code=$?
  local calls
  calls="$(wc -l <"$gh_log" | tr -d ' ')"
  if [[ "$exit_code" != "$expected_exit" ]]; then
    echo "FAIL $name: exit $exit_code, expected $expected_exit; output: $output"
    failures=$((failures + 1))
  elif [[ "$output" != *"$expected_output"* ]]; then
    echo "FAIL $name: output lacks '$expected_output': $output"
    failures=$((failures + 1))
  elif [[ "$calls" != "$expected_calls" ]]; then
    echo "FAIL $name: $calls gh calls, expected $expected_calls"
    failures=$((failures + 1))
  else
    echo "ok $name"
  fi
}

run_case "an unknown policy fails" 1 "draft must be refuse or allow" 0 \
  DRAFT_POLICY=refues EVENT_DRAFT=true CONTRACT_ONLY=false
run_case "an empty policy fails" 1 "draft must be refuse or allow" 0 \
  DRAFT_POLICY= EVENT_DRAFT=false CONTRACT_ONLY=false

run_case "allow passes a draft" 0 "" 0 \
  DRAFT_POLICY=allow EVENT_DRAFT=true CONTRACT_ONLY=false

run_case "refuse passes a ready pull request" 0 "" 0 \
  DRAFT_POLICY=refuse EVENT_DRAFT=false CONTRACT_ONLY=false
run_case "refuse passes a push (no pull request)" 0 "" 0 \
  DRAFT_POLICY=refuse EVENT_DRAFT= CONTRACT_ONLY=false

run_case "refuse fails a draft full run without a live read" 1 \
  "draft pull request; mark it ready for review to pass" 0 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=false LIVE_DRAFT=false

run_case "refuse passes a contract-only re-run that is ready now" 0 \
  "Ready for review now" 1 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=true LIVE_DRAFT=false

run_case "refuse fails a contract-only run that is still a draft" 1 \
  "draft pull request" 1 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=true LIVE_DRAFT=true

run_case "refuse fails closed when the live read fails" 1 "HTTP 502" 1 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=true GH_FAIL=1

run_case "refuse fails closed on an empty live draft field" 1 \
  "draft pull request" 1 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=true LIVE_DRAFT=
run_case "refuse fails closed on a null live draft field" 1 \
  "draft pull request" 1 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=true LIVE_DRAFT=null

gh_output="$temporary_directory/github-output"
read_output() {
  local key="$1"
  awk -F= -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$gh_output"
}

: >"$gh_output"
env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" \
  TREAT_SKIPPED_AS=fail DRAFT=allow EXEMPT_AUTHORS='dependabot[bot]' \
  ENFORCE_HOLD_LABEL=false RERUN_CONTRACT_ONLY_SIBLINGS=true \
  YIELD_WAIT_SECONDS=420 STEP_NAME='Aggregate lane results' \
  ALIAS_JOBS=$'Job A\nJob B' OPTIONS_JSON='{}' \
  bash "$script_directory/resolve-options.sh"
got_skipped="$(read_output treat-skipped-as)"
got_exempt="$(read_output exempt-authors)"
if [[ "$got_skipped" != fail || "$got_exempt" != 'dependabot[bot]' ]]; then
  echo "FAIL legacy resolve-options failed"
  failures=$((failures + 1))
else
  echo "ok legacy resolve-options preserves legacy inputs"
fi

base_json="$(read_output aggregate-base-json)"
if ! jq -e '."yield-wait-seconds" == "420" and ."alias-jobs" == "Job A\nJob B" and ."step-name" == "Aggregate lane results"' <<<"$base_json" >/dev/null; then
  echo "FAIL legacy aggregate-base-json mismatch: $base_json"
  failures=$((failures + 1))
else
  echo "ok legacy resolve-options preserves multiline alias-jobs"
fi

: >"$gh_output"
env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" \
  TREAT_SKIPPED_AS=fail DRAFT=allow EXEMPT_AUTHORS='' \
  ENFORCE_HOLD_LABEL=false RERUN_CONTRACT_ONLY_SIBLINGS=true \
  YIELD_WAIT_SECONDS=0 STEP_NAME='' ALIAS_JOBS='' \
  OPTIONS_JSON='{"treat-skipped-as":"pass","draft":"refuse","exempt-authors":"bot[bot]","enforce-hold-label":true,"rerun-contract-only-siblings":false,"yield-wait-seconds":420,"step-name":"Gate","alias-jobs":"Legacy\nGate"}' \
  bash "$script_directory/resolve-options.sh"
got_skipped="$(read_output treat-skipped-as)"
got_draft="$(read_output draft)"
got_exempt="$(read_output exempt-authors)"
got_hold="$(read_output enforce-hold-label)"
if [[ "$got_skipped" != pass || "$got_draft" != refuse || "$got_exempt" != 'bot[bot]' || "$got_hold" != true ]]; then
  echo "FAIL options-json override failed"
  failures=$((failures + 1))
else
  echo "ok options-json overrides legacy defaults"
fi

override_base="$(read_output aggregate-base-json)"
if ! jq -e '."rerun-contract-only-siblings" == "false" and ."yield-wait-seconds" == "420" and ."step-name" == "Gate" and ."alias-jobs" == "Legacy\nGate"' <<<"$override_base" >/dev/null; then
  echo "FAIL options-json aggregate-base-json mismatch: $override_base"
  failures=$((failures + 1))
else
  echo "ok options-json populates aggregate-base-json"
fi

: >"$gh_output"
if env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" OPTIONS_JSON='{bad' \
  bash "$script_directory/resolve-options.sh" >/dev/null 2>&1; then
  echo "FAIL invalid options-json must fail"
  failures=$((failures + 1))
else
  echo "ok invalid options-json fails closed"
fi

: >"$gh_output"
if env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" OPTIONS_JSON='{"unknown":1}' \
  bash "$script_directory/resolve-options.sh" >/dev/null 2>&1; then
  echo "FAIL unknown options-json key must fail"
  failures=$((failures + 1))
else
  echo "ok unknown options-json key fails closed"
fi

: >"$gh_output"
env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" \
  AGGREGATE_BASE_JSON="$base_json" CONTRACT_ONLY=true JOB_STATUS=success \
  CONTRACT_OUTCOME=failure DRAFT_OUTCOME=success \
  CONTRACT_READ_AT=2026-11-19T12:00:00Z \
  bash "$script_directory/build-aggregate-options.sh"
built_failed="$(read_output options-json)"
if ! jq -e '."yield-wait-seconds" == "0" and ."rerun-created-after" == "2026-11-19T12:00:00Z" and ."yield-to-full-run" == "true" and ."carry-forward-wait-seconds" == "0"' <<<"$built_failed" >/dev/null; then
  echo "FAIL build-aggregate-options failed contract-only drop: $built_failed"
  failures=$((failures + 1))
else
  echo "ok build-aggregate-options drops hold and sets rerun-created-after on failed contract-only run"
fi

: >"$gh_output"
env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" \
  AGGREGATE_BASE_JSON="$base_json" CONTRACT_ONLY=false JOB_STATUS=success \
  CONTRACT_OUTCOME=failure DRAFT_OUTCOME=success \
  CONTRACT_READ_AT=2026-11-19T12:00:00Z \
  bash "$script_directory/build-aggregate-options.sh"
built_full="$(read_output options-json)"
if ! jq -e '."yield-wait-seconds" == "420" and ."rerun-created-after" == "2026-11-19T12:00:00Z"' <<<"$built_full" >/dev/null; then
  echo "FAIL build-aggregate-options full run hold mismatch: $built_full"
  failures=$((failures + 1))
else
  echo "ok build-aggregate-options keeps hold on full run"
fi

if [[ "$failures" -gt 0 ]]; then
  echo "$failures case(s) failed"
  exit 1
fi
echo "all draft policy cases passed"
