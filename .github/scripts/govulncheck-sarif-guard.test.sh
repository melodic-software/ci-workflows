#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
guard="$root/actions/govulncheck/sarif-guard.sh"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

base_sarif() {
  local results="$1" findings
  findings="$(jq -cs . <<<"${2:-}")"
  printf '%s\n' "{\"version\":\"2.1.0\",\"runs\":[{\"tool\":{\"driver\":{\"name\":\"govulncheck\",\"semanticVersion\":\"v1.6.0\",\"rules\":[],\"properties\":{\"protocol_version\":\"v1.0.0\",\"scanner_name\":\"govulncheck\",\"scanner_version\":\"v1.6.0\",\"db\":\"https://vuln.go.dev\",\"scan_level\":\"symbol\",\"scan_mode\":\"source\"}}},\"results\":$results,\"properties\":{\"findings\":$findings}}]}"
}

run_guard() {
  local name="$1" scanner_exit="$2" sarif="$3"
  local input="$temporary_directory/$name.sarif"
  output="$temporary_directory/$name.out" status=0
  printf '%s\n' "$sarif" >"$input"
  GOVULNCHECK_EXIT_CODE="$scanner_exit" \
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
  run_guard "$name" 0 "$(base_sarif "${reported:-$finding}" "$findings")"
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
run_case finding-without-details 0 "$(base_sarif "$finding")" 2 "name different vulnerabilities"
run_case scanner-error 1 "$(base_sarif "$clean")" 2 "exited with status 1" 'log of the step "Install and run govulncheck"' "Fix: correct the package or build error" "only if the log shows a failed download or an unreachable vulnerability database" "Not a fix:"
for stopped in 124 137; do
  run_case "scanner-stopped-$stopped" "$stopped" "$(base_sarif "$clean")" 2 "time limit in run-govulncheck/scan.sh" "Not a fix: a longer limit"
done
run_case malformed-exit-code none "$(base_sarif "$clean")" 2 "exit code is 'none', not a number"
run_case malformed 0 '{' 2 "SARIF is malformed"
run_case unknown-level 0 "$(base_sarif "$unknown")" 2 "violates the pinned provenance schema"
run_case wrong-provenance 0 "$(base_sarif "$clean" | sed 's#https://vuln.go.dev#https://example.invalid#')" 2 "violates the pinned provenance schema"
run_case missing-results 0 '{"version":"2.1.0","runs":[{}]}' 2 "violates the pinned provenance schema"

vulnerable_frame='{"module":"example.com/lib","version":"v1.2.0","package":"example.com/lib/parse","function":"Read","receiver":"*Decoder","position":{"filename":"parse/read.go","line":7,"column":1}}'
helper_frame='{"module":"example.com/app","package":"example.com/app/internal","function":"load","position":{"filename":"internal/100%.go","line":12,"column":3}}'
entry_frame='{"module":"example.com/app","package":"example.com/app","function":"main","position":{"filename":"main.go","line":5,"column":2}}'
long_trace="{\"osv\":\"GO-3\",\"fixed_version\":\"v1.2.4\",\"trace\":[$vulnerable_frame,$vulnerable_frame,$vulnerable_frame,$entry_frame]}"
short_trace="{\"osv\":\"GO-3\",\"fixed_version\":\"v1.2.4\",\"trace\":[$vulnerable_frame,$helper_frame,$entry_frame]}"
standard_library_trace="{\"osv\":\"GO-3\",\"fixed_version\":\"v1.26.9\",\"trace\":[{\"module\":\"stdlib\",\"version\":\"v1.26.5\",\"package\":\"net/http\",\"function\":\"Get\"},$entry_frame]}"
unfixed_trace="{\"osv\":\"GO-3\",\"trace\":[$vulnerable_frame,$entry_frame]}"
unpositioned_trace="{\"osv\":\"GO-3\",\"fixed_version\":\"v1.2.4\",\"trace\":[$vulnerable_frame,{\"module\":\"example.com/app\",\"package\":\"example.com/app\",\"function\":\"init\"}]}"
with_fix() {
  sed "s/GO-3/$1/g; s/v1\.2\.4/$2/" <<<"$short_trace"
}
unrelated='{"osv":"GO-9","trace":[{"module":"example.com/other","version":"v1.0.0"}]}'
module_only='{"osv":"GO-3","fixed_version":"v1.2.4","trace":[{"module":"example.com/lib","version":"v1.2.0"}]}'

not_a_fix='Not a fix: another govulncheck version or database, or skipping this job.'
calls_shown='shows one call for each function; run it again after each removal until it shows none.'
removal='remove every call that reaches the vulnerable functions.'
module_fix() {
  printf '%s' "Fix: run \`go get example.com/lib@$1 && go mod tidy\` in the module directory (if go.mod replaces this module, change the version in the replace line instead), or $removal \`govulncheck ./...\` $calls_shown $not_a_fix"
}
heading() {
  printf '%s' "::error title=govulncheck $1::$2 in module example.com/app reaches a function with the known vulnerability $1 (https://pkg.go.dev/vuln/$1): $3."
}
library_error() {
  printf '%s' "$(heading "$1" "$2" 'example.com/lib/parse.*Decoder.Read') Module example.com/lib is at v1.2.0; $3"
}
helper_call='internal/100%25.go:12:3'
library_finding="$(library_error GO-3 "$helper_call" "fixed in v1.2.4. $(module_fix v1.2.4)")"
standard_library_finding="$(heading GO-3 main.go:5:2 net/http.Get) The Go standard library is at 1.26.5; fixed in 1.26.9. Fix: set Go 1.26.9 or later in the file that go-version-file names (for go.mod, run \`go get go@1.26.9\`), or $removal \`GOTOOLCHAIN=go1.26.5 govulncheck ./...\` $calls_shown $not_a_fix"

run_finding_case nearest-call "$unrelated$module_only$long_trace$short_trace" "$library_finding"
checkout="$temporary_directory/checkout"
mkdir -- "$checkout"
printf 'def reachable_annotations: empty;\n' >"$checkout/annotations.jq"
printf 'def data: "from the checkout";\n' >"$checkout/workflow-command.jq"
cd -- "$checkout"
run_finding_case jq-modules-in-the-checkout-are-ignored "$short_trace" "$library_finding"
cd -- "$root"
run_finding_case one-error-per-module "$standard_library_trace$short_trace" "$library_finding" "$standard_library_finding"
run_finding_case no-fixed-version "$unfixed_trace" \
  "$(library_error GO-3 main.go:5:2 "no fixed version is known. Fix: use another module, or $removal \`govulncheck ./...\` $calls_shown $not_a_fix")"
run_finding_case call-without-position "$unpositioned_trace" \
  "$(library_error GO-3 example.com/app.init "fixed in v1.2.4. $(module_fix v1.2.4)")"

reported="${finding%]},${finding#[}"
reported="${reported/GO-3/GO-5}"
run_finding_case highest-fix-in-every-error "$(with_fix GO-3 v1.2.4)$(with_fix GO-5 v1.10.0)" \
  "$(library_error GO-3 "$helper_call" "fixed in v1.2.4; other findings for it need v1.10.0. $(module_fix v1.10.0)")" \
  "$(library_error GO-5 "$helper_call" "fixed in v1.10.0. $(module_fix v1.10.0)")"
run_finding_case release-is-higher-than-its-prerelease "$(with_fix GO-3 v1.10.0)$(with_fix GO-5 v1.10.0-rc.1)" \
  "$(library_error GO-3 "$helper_call" "fixed in v1.10.0. $(module_fix v1.10.0)")" \
  "$(library_error GO-5 "$helper_call" "fixed in v1.10.0-rc.1; other findings for it need v1.10.0. $(module_fix v1.10.0)")"

run_case finding-missing-from-results 0 "$(base_sarif "$clean" "$short_trace")" 2 "name different vulnerabilities"
