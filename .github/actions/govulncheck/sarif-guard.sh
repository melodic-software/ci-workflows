#!/usr/bin/env bash
set -euo pipefail

fail_infrastructure() {
  local message="$1"
  printf '::error::govulncheck gave no usable result: %s\n' "${message//'%'/%25}" >&2
  exit 2
}

fail_output() {
  fail_infrastructure "$1. Fix: correct run-govulncheck/scan.sh or its govulncheck version, so that one symbol-level source scan against https://vuln.go.dev writes the exit code, the findings and the SARIF that sarif-guard.sh reads. Not a fix: removing a condition from sarif-guard.sh."
}

: "${GOVULNCHECK_EXIT_CODE:?GOVULNCHECK_EXIT_CODE is required}"
: "${GOVULNCHECK_FINDINGS:?GOVULNCHECK_FINDINGS is required}"
: "${GOVULNCHECK_SARIF:?GOVULNCHECK_SARIF is required}"
: "${GOVULNCHECK_VERSION:?GOVULNCHECK_VERSION is required}"

case "$GOVULNCHECK_EXIT_CODE" in
  0) ;;
  *[!0-9]*)
    fail_output "the exit code is '$GOVULNCHECK_EXIT_CODE', not a number"
    ;;
  124 | 137)
    fail_infrastructure "it was stopped, normally by the time limit in run-govulncheck/scan.sh. Fix: run \`govulncheck ./...\` in the module directory, find what makes it slow and correct that. Not a fix: a longer limit or skipping this job."
    ;;
  *)
    fail_infrastructure "it exited with status $GOVULNCHECK_EXIT_CODE. The cause is in the log of the step \"Install and run govulncheck\". Fix: correct the package or build error shown there. Run the job again only if the log shows a failed download or an unreachable vulnerability database. Not a fix: excluding the package or skipping this job."
    ;;
esac
for output in "$GOVULNCHECK_FINDINGS" "$GOVULNCHECK_SARIF"; do
  [[ -f "$output" && ! -L "$output" ]] ||
    fail_output "the output file $output is missing or is not a regular file"
done

expected_version="v${GOVULNCHECK_VERSION#v}"
if ! jq -e --arg version "$expected_version" '
  type == "object" and
  .version == "2.1.0" and
  (.runs | type == "array" and length == 1) and
  (.runs[0].tool.driver | type == "object") and
  .runs[0].tool.driver.name == "govulncheck" and
  .runs[0].tool.driver.semanticVersion == $version and
  (.runs[0].tool.driver.rules | type == "array") and
  (.runs[0].tool.driver.properties | type == "object") and
  .runs[0].tool.driver.properties.protocol_version == "v1.0.0" and
  .runs[0].tool.driver.properties.scanner_name == "govulncheck" and
  .runs[0].tool.driver.properties.scanner_version == $version and
  .runs[0].tool.driver.properties.db == "https://vuln.go.dev" and
  .runs[0].tool.driver.properties.scan_level == "symbol" and
  .runs[0].tool.driver.properties.scan_mode == "source" and
  ((.runs[0].tool.driver.properties.db_last_modified? // "") | type == "string") and
  (.runs[0].results | type == "array") and
  all(.runs[0].results[];
    type == "object" and
    (.ruleId | type == "string" and length > 0) and
    (.level == "error" or .level == "warning" or .level == "note") and
    (.message.text | type == "string" and length > 0)
  )
' "$GOVULNCHECK_SARIF" >/dev/null 2>&1; then
  fail_output "$GOVULNCHECK_SARIF: the SARIF is malformed or violates the pinned provenance schema of govulncheck $expected_version"
fi

read -r error_count warning_count note_count < <(jq -r '
  [
    ([.runs[0].results[] | select(.level == "error")] | length),
    ([.runs[0].results[] | select(.level == "warning")] | length),
    ([.runs[0].results[] | select(.level == "note")] | length)
  ] | @tsv
' "$GOVULNCHECK_SARIF")

if ((warning_count > 0 || note_count > 0)); then
  printf '::notice::govulncheck reported %s imported-package warning(s) and %s vulnerable-module note(s); neither is a reachable symbol finding.\n' \
    "$warning_count" "$note_count"
fi
if ((error_count > 0)); then
  annotations="$(
    jq -rs -L "$(dirname -- "${BASH_SOURCE[0]}")" --slurpfile sarif "$GOVULNCHECK_SARIF" '
      include "annotations";
      reachable_annotations([$sarif[0].runs[0].results[] | select(.level == "error") | .ruleId])
    ' "$GOVULNCHECK_FINDINGS"
  )" || fail_output "$GOVULNCHECK_FINDINGS and $GOVULNCHECK_SARIF do not describe the same scan"
  printf '%s\n' "$annotations" >&2
  exit 1
fi

printf 'govulncheck completed with no reachable vulnerable-symbol findings.\n'
