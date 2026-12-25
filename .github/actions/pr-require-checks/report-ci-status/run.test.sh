#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
aggregate_script="$script_directory/../aggregate-results/run.sh"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

failures=0
run_context=(
  GITHUB_SERVER_URL=https://github.com
  GITHUB_REPOSITORY=o/r
  GITHUB_RUN_ID=12
  GITHUB_RUN_ATTEMPT=2
)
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
  elif [[ "$calls" == "$expected_calls" ]]; then
    echo "ok $name"
  else
    echo "FAIL $name: $calls gh calls, expected $expected_calls"
    failures=$((failures + 1))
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
  "ready for review. If it is already ready and no newer run exists, convert it to a draft and mark it ready again. Not a fix: rerunning this check, because a rerun reuses this run's draft event, or changing the draft policy." 0 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=false LIVE_DRAFT=false

run_case "refuse passes a contract re-run after the draft became ready" 0 \
  "Ready for review now" 1 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=true LIVE_DRAFT=false
run_case "refuse fails a contract run while the draft is live" 1 \
  "ready for review. If this check does not start again by itself after that, re-run it. Not a fix: changing the draft policy." 1 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=true LIVE_DRAFT=true
run_case "refuse fails a contract run that cannot read the draft state" 1 \
  "::error::draft policy: GitHub did not return this pull request's draft state." 1 \
  DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=true GH_FAIL=1

gh_output="$temporary_directory/github-output"
read_output() {
  local key="$1"
  awk -F= -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$gh_output"
}

: >"$gh_output"
env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" \
  TREAT_SKIPPED_AS=fail DRAFT=allow \
  RESULTS="success success" OPTIONS_JSON='{}' \
  bash "$script_directory/resolve-options.sh"
got_skipped="$(read_output treat-skipped-as)"
got_fail_on_draft="$(read_output fail-on-draft)"
got_results="$(read_output results)"
if [[ "$got_skipped" != fail || "$got_fail_on_draft" != true || "$got_results" != "success success" ]]; then
  echo "FAIL default resolve-options failed"
  failures=$((failures + 1))
else
  echo "ok default resolve-options preserves defaults including fail-on-draft=true"
fi

: >"$gh_output"
env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" \
  TREAT_SKIPPED_AS=fail DRAFT=allow FAIL_ON_DRAFT=true \
  OPTIONS_JSON='{"treat-skipped-as":"pass","draft":"refuse","fail-on-draft":false}' \
  bash "$script_directory/resolve-options.sh"
got_skipped="$(read_output treat-skipped-as)"
got_draft="$(read_output draft)"
got_fail_on_draft="$(read_output fail-on-draft)"
if [[ "$got_skipped" != pass || "$got_draft" != refuse || "$got_fail_on_draft" != false ]]; then
  echo "FAIL options-json override failed"
  failures=$((failures + 1))
else
  echo "ok options-json overrides defaults including fail-on-draft"
fi

run_resolve_rejection_case() {
  local name="$1"
  shift
  : >"$gh_output"
  if env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" "$@" \
    bash "$script_directory/resolve-options.sh" >/dev/null 2>&1; then
    echo "FAIL $name: resolve-options must fail"
    failures=$((failures + 1))
  else
    echo "ok $name"
  fi
}

run_resolve_rejection_case "invalid fail-on-draft fails closed" FAIL_ON_DRAFT=maybe RESULTS="success"
run_resolve_rejection_case "invalid options-json fails closed" OPTIONS_JSON='{bad'
run_resolve_rejection_case "unknown options-json key fails closed" OPTIONS_JSON='{"unknown":1}'

run_scope_case() {
  local name="$1" expected_agg_rc="$2" options_json="$3" event_name="${4:-pull_request}"
  : >"$gh_output"
  if ! env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" EVENT_NAME="$event_name" \
    OPTIONS_JSON="$options_json" bash "$script_directory/resolve-options.sh" >/dev/null 2>&1; then
    echo "FAIL $name: resolve-options failed unexpectedly"
    failures=$((failures + 1))
    return
  fi
  local res treat rc=0
  res="$(read_output results)"
  treat="$(read_output treat-skipped-as)"
  env -i PATH="$PATH" "${run_context[@]}" RESULTS="$res" TREAT_SKIPPED_AS="$treat" \
    bash "$aggregate_script" >/dev/null 2>&1 || rc=$?
  if [[ "$rc" == "$expected_agg_rc" ]]; then
    echo "ok $name"
  else
    echo "FAIL $name: aggregate rc=$rc expected=$expected_agg_rc (results='$res', treat='$treat')"
    failures=$((failures + 1))
  fi
}

run_scope_case "authorized skip via scope-map and scope-outputs passes with treat-skipped-as=fail" 0 \
  '{"treat-skipped-as":"fail","needs-status":{"select-tests":"success","test-bash":"skipped","test-python":"skipped","lint-repo":"success"},"scope-outputs":{"run_bash":"false","run_python":"false"},"scope-map":{"test-bash":"run_bash","test-python":"run_python"}}'

run_scope_case "authorized skip via direct run_<lane> convention passes" 0 \
  '{"treat-skipped-as":"fail","needs-status":{"select-tests":"success","lint-shell":"skipped","check-tests":"success"},"scope-outputs":{"run_lint_shell":"false"}}'

run_scope_case "unauthorized skipped lane without scope-outputs entry fails closed" 1 \
  '{"treat-skipped-as":"fail","needs-status":{"select-tests":"success","test-bash":"skipped","lint-repo":"success"},"scope-outputs":{"run_python":"false"},"scope-map":{"test-bash":"run_bash"}}'

run_scope_case "skipped lane whose scope-output is true fails closed" 1 \
  '{"treat-skipped-as":"fail","needs-status":{"select-tests":"success","test-bash":"skipped"},"scope-outputs":{"run_bash":"true"},"scope-map":{"test-bash":"run_bash"}}'

run_scope_case "skipped lane fails closed when scope-job failed" 1 \
  '{"treat-skipped-as":"fail","needs-status":{"select-tests":"failure","test-bash":"skipped"},"scope-outputs":{"run_bash":"false"},"scope-map":{"test-bash":"run_bash"}}'

run_scope_case "event-sanctioned skip passes on matching event" 0 \
  '{"treat-skipped-as":"fail","needs-status":{"select-tests":"success","mark-lanes":"skipped"},"event-sanctioned-skips":{"merge_group":["mark-lanes"]}}' \
  "merge_group"

run_scope_case "event-sanctioned skip fails closed on non-matching event" 1 \
  '{"treat-skipped-as":"fail","needs-status":{"select-tests":"success","mark-lanes":"skipped"},"event-sanctioned-skips":{"merge_group":["mark-lanes"]}}' \
  "pull_request"

run_named_lanes_case() {
  local name="$1" expected_rc="$2" expected_output="$3" results="$4" options_json="$5"
  : >"$gh_output"
  local output resolved_lanes treat_skipped rc=0
  output="$(env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" EVENT_NAME=pull_request \
    RESULTS="$results" OPTIONS_JSON="$options_json" \
    bash "$script_directory/resolve-options.sh" 2>&1)" || rc=$?
  if [[ "$rc" == 0 ]]; then
    resolved_lanes="$(read_output results)"
    treat_skipped="$(read_output treat-skipped-as)"
    output="$(env -i PATH="$PATH" "${run_context[@]}" RESULTS="$resolved_lanes" \
      TREAT_SKIPPED_AS="$treat_skipped" bash "$aggregate_script" 2>&1)" || rc=$?
  fi
  if [[ "$rc" != "$expected_rc" || "$output" != *"$expected_output"* ]]; then
    echo "FAIL $name: exit $rc, expected $expected_rc with '$expected_output'; output: $output"
    failures=$((failures + 1))
  else
    echo "ok $name"
  fi
}

needs_json() {
  jq -n --arg lint "$1" --arg test "$2" \
    '{lint: {result: $lint, outputs: {note: "a = b"}}, test: {result: $test, outputs: {}}}'
}

run_named_lanes_case "toJSON(needs) names a failed lane" 1 "Failed: lint. Fix: " \
  "$(needs_json failure skipped)" '{"treat-skipped-as":"pass"}'
run_named_lanes_case "the lane passes once its job succeeds" 0 "All jobs passed or were skipped." \
  "$(needs_json success skipped)" '{"treat-skipped-as":"pass"}'
run_named_lanes_case "toJSON(needs) names a cancelled lane" 1 "Cancelled: test. " \
  "$(needs_json success cancelled)" '{}'
run_named_lanes_case "toJSON(needs) names a skipped lane that skip rules do not allow" 1 \
  "Skipped but required: test. " "$(needs_json success skipped)" '{}'
run_named_lanes_case "toJSON(needs) follows the skip rules in options-json" 0 "All jobs passed." \
  "$(needs_json success skipped)" '{"event-sanctioned-skips":{"pull_request":["test"]}}'
run_named_lanes_case "needs-status names a failed lane" 1 "Failed: lint. " \
  "" '{"needs-status":{"lint":"failure","test":"success"}}'
run_named_lanes_case "needs-status wins over toJSON(needs)" 0 "All jobs passed." \
  "$(needs_json failure failure)" '{"needs-status":{"lint":"success"}}'
run_named_lanes_case "a null needs-status leaves toJSON(needs) in force" 1 "Failed: lint. " \
  "$(needs_json failure success)" '{"needs-status":null}'
run_named_lanes_case "toJSON(needs) works with an empty options-json" 1 "Failed: lint. " \
  "$(needs_json failure success)" ""
run_named_lanes_case "toJSON(needs) without needs fails closed" 1 "results must be a non-empty JSON object" \
  "{}" '{}'
run_named_lanes_case "an empty needs-status is named as the bad input" 1 "needs-status must be a non-empty JSON object" \
  "$(needs_json success success)" '{"needs-status":{}}'
run_named_lanes_case "an unknown needs-status result names the lane" 1 \
  'needs-status job "lint" must have the result success, failure, cancelled or skipped, got "timed_out". Fix: ' \
  "$(needs_json success success)" '{"needs-status":{"lint":"timed_out"}}'
run_named_lanes_case "the stated fix for needs-status clears the check" 0 "All jobs passed." \
  "$(needs_json success success)" '{}'
run_named_lanes_case "a lane without a result is named" 1 'results job "lint" must have the result' \
  '{"lint":{"outputs":{}}}' '{}'
run_named_lanes_case "a lane name with a space fails closed" 1 'needs-status job "my lane" must be a job id' \
  "" '{"needs-status":{"my lane":"success"}}'
run_named_lanes_case "a lane name with a line break fails closed" 1 'needs-status job "a\nb=c" must be a job id' \
  "" '{"needs-status":{"a\nb=c":"success"}}'
run_named_lanes_case "a lane name with a separator cannot inject annotation escapes" 1 'needs-status job "a=%250Ab" must be a job id' \
  "" '{"needs-status":{"a=%0Ab":"success"}}'
run_named_lanes_case "a bad skip rule is named" 1 "scope-outputs must be a JSON object" \
  "$(needs_json success success)" '{"scope-outputs":[]}'
run_named_lanes_case "an unsupported option lists the supported ones" 1 "unsupported key(s): bogus. Fix: use only treat-skipped-as, draft, " \
  "success" '{"bogus":1}'
run_named_lanes_case "JSON after leading whitespace is read as JSON" 1 "Failed: lint. " \
  $'\n  '"$(needs_json failure success)" '{}'
run_named_lanes_case "a second JSON value fails closed" 1 "results must be one JSON object" \
  '{"lint":"success"} {"test":"failure"}' '{}'
run_named_lanes_case "malformed JSON fails closed" 1 "results must be one JSON object (jq: parse error: " \
  '{"lint":' '{}'

scoped_needs_json() {
  jq -n --arg scope "$1" --argjson outputs "$2" \
    '{scope: {result: $scope, outputs: $outputs}, test: {result: "skipped", outputs: {}}}'
}

scope_options='{"scope-job":"scope","scope-map":{"test":"code"}}'
run_named_lanes_case "the scope job's results output allows a skip" 0 "All jobs passed." \
  "$(scoped_needs_json success '{"results":"{\"code\":\"false\"}"}')" "$scope_options"
run_named_lanes_case "the scope job's results output refuses a skip" 1 "Skipped but required: test. " \
  "$(scoped_needs_json success '{"results":"{\"code\":\"true\"}"}')" "$scope_options"
run_named_lanes_case "a scope job that failed without outputs is named" 1 "Failed: scope. " \
  "$(scoped_needs_json failure '{}')" "$scope_options"
run_named_lanes_case "a scope job that failed with an empty results output is named" 1 "Failed: scope. " \
  "$(scoped_needs_json failure '{"results":""}')" "$scope_options"
run_named_lanes_case "an empty scope-outputs value names the failed job as the cause" 1 \
  "reads an output of a job that failed, that output is empty: remove " \
  "$(scoped_needs_json failure '{}')" '{"scope-job":"scope","scope-map":{"test":"code"},"scope-outputs": }'
run_named_lanes_case "a results output that is not a JSON object allows no skip" 1 "Skipped but required: test. " \
  "$(scoped_needs_json success '{"results":"5"}')" "$scope_options"
run_named_lanes_case "a scope job with one output per filter group allows a skip" 0 "All jobs passed." \
  "$(scoped_needs_json success '{"code":"false"}')" "$scope_options"
run_named_lanes_case "an output beside results still allows a skip" 0 "All jobs passed." \
  "$(scoped_needs_json success '{"results":"{\"docs\":\"true\"}","code":"false"}')" "$scope_options"
run_named_lanes_case "the results output wins over an output of the same name" 1 "Skipped but required: test. " \
  "$(scoped_needs_json success '{"results":"{\"code\":\"true\"}","code":"false"}')" "$scope_options"
run_named_lanes_case "scope-outputs wins over the scope job's results output" 1 "Skipped but required: test. " \
  "$(scoped_needs_json success '{"results":"{\"code\":\"false\"}"}')" \
  '{"scope-job":"scope","scope-map":{"test":"code"},"scope-outputs":{"code":"true"}}'

run_not_run_case() {
  local name="$1" expected_notice="$2" expected_rows="$3" options_json="$4" event_draft="${5:-false}"
  local summary_file="$temporary_directory/summary" output rows
  : >"$gh_output"
  : >"$summary_file"
  output="$(env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" GITHUB_STEP_SUMMARY="$summary_file" \
    EVENT_NAME=pull_request EVENT_DRAFT="$event_draft" OPTIONS_JSON="$options_json" \
    bash "$script_directory/resolve-options.sh" 2>&1)" || output="exit $?: $output"
  rows="$(grep '^| [a-z]' "$summary_file" || true)"
  if [[ "$output" != "$expected_notice" || "$rows" != "$expected_rows" ]]; then
    echo "FAIL $name: notice '$output', summary rows '$rows'"
    failures=$((failures + 1))
  else
    echo "ok $name"
  fi
}

run_not_run_case "a job that no changed file needs is listed with its reason" \
  "::notice title=CI Status::Did not run: test, audit (no changed file needs it)" \
  "| test, audit | No changed file needs it |" \
  '{"needs-status":{"scope":"success","test":"skipped","audit":"skipped"},"scope-job":"scope","scope-outputs":{"code":"false","audit":"false"},"scope-map":{"test":"code"}}'
for step_name in "Resolve report options" "Apply the draft policy"; do
  step_text="$(awk -v start="    - name: $step_name" '/^    - name: /{inside = ($0 == start)} inside' "$script_directory/action.yml")"
  if grep -qxF "        EVENT_DRAFT: \${{ github.event.pull_request.draft }}" <<<"$step_text"; then
    echo "ok the step '$step_name' reads the draft state of the event"
  else
    echo "FAIL action.yml: the step '$step_name' does not set EVENT_DRAFT from github.event.pull_request.draft"
    failures=$((failures + 1))
  fi
done
aggregate_step="$(sed -n '/- name: Aggregate lane results/,/- name: /p' "$script_directory/action.yml")"
if grep -qxF "        draft-refused: \${{ steps.resolve.outputs.draft == 'refuse' && github.event.pull_request.draft == true }}" <<<"$aggregate_step"; then
  echo "ok the aggregation learns that the pull request is a refused draft"
else
  echo "FAIL action.yml: the step 'Aggregate lane results' does not set draft-refused from the draft policy and the event"
  failures=$((failures + 1))
fi

run_not_run_case "a refused draft is the reason that its jobs did not run" \
  "::notice title=CI Status::Did not run: test (the pull request is a draft)" \
  "| test | The pull request is a draft |" \
  '{"draft":"refuse","needs-status":{"scope":"success","test":"skipped"},"scope-job":"scope","scope-outputs":{"test":"false"}}' true
run_not_run_case "an allowed draft runs its jobs, so changed files are the reason" \
  "::notice title=CI Status::Did not run: test (no changed file needs it)" \
  "| test | No changed file needs it |" \
  '{"draft":"allow","needs-status":{"scope":"success","test":"skipped"},"scope-job":"scope","scope-outputs":{"test":"false"}}' true
run_not_run_case "a refusing check of a ready pull request names changed files as the reason" \
  "::notice title=CI Status::Did not run: test (no changed file needs it)" \
  "| test | No changed file needs it |" \
  '{"draft":"refuse","needs-status":{"scope":"success","test":"skipped"},"scope-job":"scope","scope-outputs":{"test":"false"}}'
run_not_run_case "a job that does not run on this event is listed with its reason" \
  "::notice title=CI Status::Did not run: test (no changed file needs it); sync (does not run on pull_request)" \
  $'| test | No changed file needs it |\n| sync | Does not run on `pull_request` |' \
  '{"needs-status":{"scope":"success","test":"skipped","sync":"skipped"},"scope-job":"scope","scope-outputs":{"test":"false"},"event-sanctioned-skips":{"pull_request":["sync"]}}'
run_not_run_case "nothing is listed when every job ran" "" "" \
  '{"needs-status":{"scope":"success","test":"success"},"scope-job":"scope","scope-outputs":{"test":"false"}}'
run_not_run_case "a skip that no rule allows is not listed as allowed" "" "" \
  '{"needs-status":{"scope":"success","test":"skipped"},"scope-job":"scope","scope-outputs":{"test":"true"}}'
run_named_lanes_case "a caller cannot pass its own not-needed result" 1 "Not a job result: test (not-needed)" \
  "lint=success test=not-needed" '{}'

run_earlier_pass_case() {
  local name="$1" expected_rc="$2" expected_output="$3" event="$4" lookup="$5" test_result="$6"
  local results output rc=0
  results="$(jq -n --argjson lookup "$lookup" --arg test "$test_result" \
    '{lookup: $lookup, checks: {result: "skipped", outputs: {}}, test: {result: $test}}')"
  : >"$gh_output"
  output="$(env -i PATH="$PATH" "${run_context[@]}" GITHUB_OUTPUT="$gh_output" EVENT_NAME="$event" \
    RESULTS="$results" OPTIONS_JSON='{"earlier-pass-job":"lookup","scope-job":"checks"}' \
    bash "$script_directory/resolve-options.sh" 2>&1)" || rc=$?
  if [[ "$rc" == 0 ]]; then
    local resolved_lanes
    resolved_lanes="$(read_output results)"
    output+="$(env -i PATH="$PATH" "${run_context[@]}" RESULTS="$resolved_lanes" \
      TREAT_SKIPPED_AS=fail bash "$aggregate_script" 2>&1)" || rc=$?
  fi
  if [[ "$rc" != "$expected_rc" || "$output" != *"$expected_output"* ]]; then
    echo "FAIL $name: exit $rc, expected $expected_rc with '$expected_output'; output: $output"
    failures=$((failures + 1))
  else
    echo "ok $name"
  fi
}

earlier_run=https://github.com/o/r/actions/runs/7
found='{"result":"success","outputs":{"run-url":"'"$earlier_run"'"}}'
run_earlier_pass_case "skipped jobs pass in the queue with an earlier pass" 0 \
  "Did not run: checks, test (passed on the same files in ${earlier_run})" merge_group "$found" skipped
run_earlier_pass_case "a failed job still fails with an earlier pass" 1 "Failed: test. " merge_group "$found" failure
run_earlier_pass_case "a pull request cannot use an earlier pass" 1 "Skipped but required: checks, test. " \
  pull_request "$found" skipped
run_earlier_pass_case "no earlier pass leaves skipped jobs required" 1 "Skipped but required: checks, test. " \
  merge_group '{"result":"success","outputs":{"run-url":""}}' skipped
run_earlier_pass_case "a lookup without outputs leaves skipped jobs required" 1 "Skipped but required: checks, test. " \
  merge_group '{"result":"success"}' skipped
run_earlier_pass_case "a failed lookup gives no earlier pass" 1 "Skipped but required: checks, test. " \
  merge_group '{"result":"failure","outputs":{"run-url":"'"$earlier_run"'"}}' skipped
run_earlier_pass_case "an address of another repository gives no earlier pass" 1 "Skipped but required: checks, test. " \
  merge_group '{"result":"success","outputs":{"run-url":"https://github.com/o/other/actions/runs/7"}}' skipped
run_named_lanes_case "a failed lookup does not fail jobs that ran" 0 "All jobs passed." \
  '{"lookup":{"result":"failure","outputs":{}},"test":{"result":"success"}}' '{"earlier-pass-job":"lookup"}'
run_named_lanes_case "a lookup alone is not a result" 1 "must be a non-empty JSON object" \
  '{"lookup":{"result":"success","outputs":{}}}' '{"earlier-pass-job":"lookup"}'

run_preflight_case() {
  local name="$1" expected_rc="$2" expected_output="$3" event="$4" preflight="$5" checks_result="$6" test_result="$7"
  local results output rc=0
  results="$(jq -n --argjson preflight "$preflight" --arg checks "$checks_result" --arg test "$test_result" \
    '{preflight: $preflight, checks: {result: $checks, outputs: {}}, test: {result: $test, outputs: {}}}')"
  : >"$gh_output"
  output="$(env -i PATH="$PATH" "${run_context[@]}" GITHUB_OUTPUT="$gh_output" EVENT_NAME="$event" \
    RESULTS="$results" OPTIONS_JSON='{"earlier-pass-job":"preflight","scope-job":"preflight","scope-map":{"test":"code"}}' \
    bash "$script_directory/resolve-options.sh" 2>&1)" || rc=$?
  if [[ "$rc" == 0 ]]; then
    local resolved_lanes
    resolved_lanes="$(read_output results)"
    output+="$(env -i PATH="$PATH" "${run_context[@]}" RESULTS="$resolved_lanes" \
      TREAT_SKIPPED_AS=fail bash "$aggregate_script" 2>&1)" || rc=$?
  fi
  if [[ "$rc" != "$expected_rc" || "$output" != *"$expected_output"* ]]; then
    echo "FAIL $name: exit $rc, expected $expected_rc with '$expected_output'; output: $output"
    failures=$((failures + 1))
  else
    echo "ok $name"
  fi
}

preflight_hit='{"result":"success","outputs":{"run-url":"'"$earlier_run"'","results":""}}'
preflight_miss_skip='{"result":"success","outputs":{"run-url":"","results":"{\"code\":\"false\"}"}}'
preflight_miss_need='{"result":"success","outputs":{"run-url":"","results":"{\"code\":\"true\"}"}}'
run_preflight_case "single preflight job passes skipped checks and tests on merge_group hit" 0 \
  "Did not run: checks, test (passed on the same files in ${earlier_run})" merge_group "$preflight_hit" skipped skipped
run_preflight_case "single preflight job fails closed on merge_group hit when a lane failed" 1 \
  "Failed: test. " merge_group "$preflight_hit" skipped failure
run_preflight_case "single preflight job authorizes scope skip on merge_group miss" 0 \
  "Did not run: test (no changed file needs it)" merge_group "$preflight_miss_skip" success skipped
run_preflight_case "single preflight job refuses unauthorized skip on merge_group miss" 1 \
  "Skipped but required: test. " merge_group "$preflight_miss_need" success skipped
run_preflight_case "single preflight job authorizes scope skip on pull_request" 0 \
  "Did not run: test (no changed file needs it)" pull_request "$preflight_miss_skip" success skipped
run_preflight_case "single preflight job failure fails CI Status on pull_request" 1 \
  "Failed: preflight. " pull_request '{"result":"failure","outputs":{}}' skipped skipped
run_named_lanes_case "single preflight job alone is not a result" 1 "must be a non-empty JSON object" \
  '{"preflight":{"result":"success","outputs":{"run-url":"'"$earlier_run"'"}}}' \
  '{"earlier-pass-job":"preflight","scope-job":"preflight"}'

oversized_pad="$(printf '%*s' 21050 '' | tr ' ' 'a')"
run_resolve_rejection_case "oversized options-json (>21000 chars) fails closed" \
  OPTIONS_JSON="{\"event-name\":\"${oversized_pad}\"}"

run_results_normalization_case() {
  local name="$1" raw_results="$2" expected_results="$3" treat_skipped="${4:-pass}" expected_agg_rc="${5:-0}"
  : >"$gh_output"
  if ! env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" \
    TREAT_SKIPPED_AS="$treat_skipped" DRAFT=allow FAIL_ON_DRAFT=true \
    RESULTS="$raw_results" OPTIONS_JSON='{}' \
    bash "$script_directory/resolve-options.sh" >/dev/null 2>&1; then
    echo "FAIL $name: resolve-options failed unexpectedly"
    failures=$((failures + 1))
    return
  fi
  local got_results output_lines agg_rc=0
  got_results="$(read_output results)"
  output_lines="$(wc -l <"$gh_output" | tr -d ' ')"
  env -i PATH="$PATH" "${run_context[@]}" RESULTS="$got_results" TREAT_SKIPPED_AS="$treat_skipped" \
    bash "$aggregate_script" >/dev/null 2>&1 || agg_rc=$?
  if [[ "$got_results" != "$expected_results" ]]; then
    echo "FAIL $name: got results='$got_results', expected '$expected_results'"
    failures=$((failures + 1))
  elif [[ "$output_lines" != 4 ]]; then
    echo "FAIL $name: expected 4 GITHUB_OUTPUT lines, got $output_lines"
    failures=$((failures + 1))
  elif [[ "$agg_rc" == "$expected_agg_rc" ]]; then
    echo "ok $name"
  else
    echo "FAIL $name: aggregate rc=$agg_rc expected=$expected_agg_rc (results='$got_results')"
    failures=$((failures + 1))
  fi
}

run_results_normalization_case \
  "multiline RESULTS (YAML literal block) normalizes to single spaces" \
  $'success\nsuccess\nskipped\n' \
  "success success skipped" \
  "pass" 0

run_results_normalization_case \
  "multiline RESULTS without trailing newline normalizes to single spaces" \
  $'success\nsuccess\nskipped' \
  "success success skipped" \
  "fail" 1

run_results_normalization_case \
  "mixed CRLF, tabs, repeated spaces, and outer whitespace normalize cleanly" \
  $'  \t success \r\n\t failure  \n  skipped \r\n ' \
  "success failure skipped" \
  "pass" 1

run_results_normalization_case \
  "whitespace-only multiline RESULTS normalizes to empty and fails aggregation" \
  $'  \n\t \r\n ' \
  "" \
  "pass" 1

run_results_normalization_case \
  "multiline RESULTS does not expand globs or inject GITHUB_OUTPUT lines" \
  $'success\n*\nevil=injected' \
  "success * evil=injected" \
  "pass" 1

run_resolve_rejection_case \
  "multiline TREAT_SKIPPED_AS fails closed" \
  TREAT_SKIPPED_AS=$'fail\nevil=1' RESULTS="success"
run_resolve_rejection_case \
  "multiline DRAFT fails closed" \
  DRAFT=$'allow\nevil=1' RESULTS="success"
run_resolve_rejection_case \
  "carriage-return DRAFT fails closed" \
  DRAFT=$'allow\revil=1' RESULTS="success"
run_resolve_rejection_case \
  "multiline FAIL_ON_DRAFT fails closed" \
  FAIL_ON_DRAFT=$'true\nevil=1' RESULTS="success"
run_resolve_rejection_case \
  "multiline options-json treat-skipped-as fails closed" \
  RESULTS="success" OPTIONS_JSON='{"treat-skipped-as":"pass\nevil=1"}'
run_resolve_rejection_case \
  "multiline options-json draft fails closed" \
  RESULTS="success" OPTIONS_JSON='{"draft":"allow\nevil=1"}'
run_resolve_rejection_case \
  "multiline options-json fail-on-draft fails closed" \
  RESULTS="success" OPTIONS_JSON='{"fail-on-draft":"true\nevil=1"}'

if [[ "$failures" -gt 0 ]]; then
  echo "$failures case(s) failed"
  exit 1
fi
echo "all report-ci-status cases passed"
