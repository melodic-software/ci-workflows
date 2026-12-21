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

gh_output="$temporary_directory/github-output"
read_output() {
  local key="$1"
  awk -F= -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$gh_output"
}

: >"$gh_output"
env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" \
  TREAT_SKIPPED_AS=fail DRAFT=allow EXEMPT_AUTHORS='dependabot[bot]' \
  ENFORCE_HOLD_LABEL=false OPTIONS_JSON='{}' \
  bash "$script_directory/resolve-options.sh"
got_skipped="$(read_output treat-skipped-as)"
got_exempt="$(read_output exempt-authors)"
if [[ "$got_skipped" != fail || "$got_exempt" != 'dependabot[bot]' ]]; then
  echo "FAIL legacy resolve-options failed"
  failures=$((failures + 1))
else
  echo "ok legacy resolve-options preserves legacy inputs"
fi

: >"$gh_output"
env -i PATH="$PATH" GITHUB_OUTPUT="$gh_output" \
  TREAT_SKIPPED_AS=fail DRAFT=allow EXEMPT_AUTHORS='' \
  ENFORCE_HOLD_LABEL=false \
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
  echo "ok options-json overrides legacy defaults and accepts deprecated keys"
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

if [[ "$failures" -gt 0 ]]; then
  echo "$failures case(s) failed"
  exit 1
fi
echo "all report-ci-status cases passed"
