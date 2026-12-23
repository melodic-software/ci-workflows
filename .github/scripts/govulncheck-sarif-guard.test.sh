#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
guard="$root/actions/govulncheck/sarif-guard.sh"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

base_sarif() {
  local results="$1"
  printf '%s\n' "{\"version\":\"2.1.0\",\"runs\":[{\"tool\":{\"driver\":{\"name\":\"govulncheck\",\"semanticVersion\":\"v1.6.0\",\"rules\":[],\"properties\":{\"protocol_version\":\"v1.0.0\",\"scanner_name\":\"govulncheck\",\"scanner_version\":\"v1.6.0\",\"db\":\"https://vuln.go.dev\",\"scan_level\":\"symbol\",\"scan_mode\":\"source\"}}},\"results\":$results}]}"
}

run_guard() {
  local name="$1" scanner_exit="$2" sarif="$3" findings="${4:-}"
  local input="$temporary_directory/$name.sarif"
  output="$temporary_directory/$name.out" status=0
  printf '%s\n' "$sarif" >"$input"
  printf '%s\n' "$findings" >"$temporary_directory/$name.json"
  GOVULNCHECK_EXIT_CODE="$scanner_exit" \
    GOVULNCHECK_FINDINGS="$temporary_directory/$name.json" \
    GOVULNCHECK_SARIF="$input" \
    GOVULNCHECK_VERSION=1.6.0 \
    bash "$guard" >"$output" 2>&1 || status=$?
}

fail_case() {
  printf 'FAIL: %s\n' "$1" >&2
  cat "$output" >&2
  exit 1
}

run_case() {
  local name="$1" expected="$4" pattern
  run_guard "$1" "$2" "$3"
  [[ "$status" == "$expected" ]] || fail_case "$name (status $status, expected $expected)"
  for pattern in "${@:5}"; do
    grep -Fq -- "$pattern" "$output" || fail_case "$name does not say: $pattern"
  done
  printf 'PASS: %s\n' "$name"
}

run_finding_case() {
  local name="$1" findings="$2" expected
  run_guard "$name" 0 "$(base_sarif "$finding")" "$findings"
  [[ "$status" == 1 ]] || fail_case "$name (status $status, expected 1)"
  for expected in "${@:3}"; do
    grep -Fxq -- "$expected" "$output" || fail_case "$name does not print the line: $expected"
  done
  [[ "$(grep -c '^::error' "$output")" == $(($# - 2)) ]] || fail_case "$name prints another number of errors"
  printf 'PASS: %s\n' "$name"
}

clean='[]'
informational='[{"ruleId":"GO-1","level":"warning","message":{"text":"imported"}},{"ruleId":"GO-2","level":"note","message":{"text":"module"}}]'
finding='[{"ruleId":"GO-3","level":"error","message":{"text":"reachable"}}]'
unknown='[{"ruleId":"GO-4","level":"none","message":{"text":"unknown"}}]'

run_case clean 0 "$(base_sarif "$clean")" 0 "no reachable vulnerable-symbol findings"
run_case informational 0 "$(base_sarif "$informational")" 0 "neither is a reachable symbol finding"
run_case finding-without-details 0 "$(base_sarif "$finding")" 2 "do not describe the same scan"
run_case scanner-error 1 "$(base_sarif "$clean")" 2 "exited with status 1" 'log of the step "Install and run govulncheck"' "Fix: correct the package or build error" "only if the log shows a failed download or an unreachable vulnerability database" "Not a fix:"
run_case scanner-timeout 124 "$(base_sarif "$clean")" 2 "time limit in run-govulncheck/scan.sh" "Not a fix: a longer limit"
run_case malformed-exit-code none "$(base_sarif "$clean")" 2 "exit code is 'none', not a number"
run_case malformed 0 '{' 2 "SARIF is malformed"
run_case unknown-level 0 "$(base_sarif "$unknown")" 2 "violates the pinned provenance schema"
run_case wrong-provenance 0 "$(base_sarif "$clean" | sed 's#https://vuln.go.dev#https://example.invalid#')" 2 "violates the pinned provenance schema"
run_case missing-results 0 '{"version":"2.1.0","runs":[{}]}' 2 "violates the pinned provenance schema"

vulnerable_frame='{"module":"example.com/lib","version":"v1.2.0","package":"example.com/lib/parse","function":"Read","receiver":"*Decoder","position":{"filename":"parse/read.go","line":7,"column":1}}'
helper_frame='{"module":"example.com/app","package":"example.com/app/internal","function":"load","position":{"filename":"internal/100%.go","line":12,"column":3}}'
entry_frame='{"module":"example.com/app","package":"example.com/app","function":"main","position":{"filename":"main.go","line":5,"column":2}}'
long_trace="{\"finding\":{\"osv\":\"GO-3\",\"fixed_version\":\"v1.2.4\",\"trace\":[$vulnerable_frame,$vulnerable_frame,$vulnerable_frame,$entry_frame]}}"
short_trace="{\"finding\":{\"osv\":\"GO-3\",\"fixed_version\":\"v1.2.4\",\"trace\":[$vulnerable_frame,$helper_frame,$entry_frame]}}"
standard_library_trace="{\"finding\":{\"osv\":\"GO-3\",\"fixed_version\":\"v1.26.9\",\"trace\":[{\"module\":\"stdlib\",\"version\":\"v1.26.5\",\"package\":\"net/http\",\"function\":\"Get\"},$entry_frame]}}"
unfixed_trace="{\"finding\":{\"osv\":\"GO-3\",\"trace\":[$vulnerable_frame,$entry_frame]}}"
unpositioned_trace="{\"finding\":{\"osv\":\"GO-3\",\"fixed_version\":\"v1.2.4\",\"trace\":[$vulnerable_frame,{\"module\":\"example.com/app\",\"package\":\"example.com/app\",\"function\":\"init\"}]}}"
unrelated='{"finding":{"osv":"GO-9","trace":[{"module":"example.com/other","version":"v1.0.0"}]}}'
module_only='{"finding":{"osv":"GO-3","fixed_version":"v1.2.4","trace":[{"module":"example.com/lib","version":"v1.2.0"}]}}'

not_a_fix='Not a fix: another govulncheck version or database, or skipping this job.'
upgrade_target="With several findings for the same module, use the highest fixed version."
module_fix="$upgrade_target Fix: run \`go get example.com/lib@v1.2.4 && go mod tidy\` in the module directory, or remove every call that reaches the vulnerable functions (\`govulncheck ./...\` lists them)."
start='::error title=govulncheck GO-3::'
rule='reaches a function with the known vulnerability GO-3 (https://pkg.go.dev/vuln/GO-3):'
library_finding="$start""internal/100%25.go:12:3 in module example.com/app $rule example.com/lib/parse.*Decoder.Read. Module example.com/lib is at v1.2.0; fixed in v1.2.4. $module_fix $not_a_fix"
standard_library_finding="$start""main.go:5:2 in module example.com/app $rule net/http.Get. The Go standard library is at 1.26.5; fixed in 1.26.9. $upgrade_target Fix: set Go 1.26.9 or later in the file that go-version-file names (for go.mod, run \`go get go@1.26.9\`), or remove every call that reaches the vulnerable functions (\`govulncheck ./...\` lists them). $not_a_fix"

run_finding_case nearest-call "$unrelated$module_only$long_trace$short_trace" "$library_finding"
run_finding_case one-error-per-module "$standard_library_trace$short_trace" "$library_finding" "$standard_library_finding"
run_finding_case no-fixed-version "$unfixed_trace" \
  "$start""main.go:5:2 in module example.com/app $rule example.com/lib/parse.*Decoder.Read. Module example.com/lib is at v1.2.0; no fixed version is known. Fix: remove every call that reaches the vulnerable functions (\`govulncheck ./...\` lists them), for example by using another module. $not_a_fix"
run_finding_case call-without-position "$unpositioned_trace" \
  "$start""example.com/app.init in module example.com/app $rule example.com/lib/parse.*Decoder.Read. Module example.com/lib is at v1.2.0; fixed in v1.2.4. $module_fix $not_a_fix"
