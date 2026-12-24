#!/usr/bin/env bash
set -euo pipefail

: "${GOVULNCHECK:?}" "${RUNNER_TEMP:?}" "${GITHUB_OUTPUT:?}"

messages="${RUNNER_TEMP}/govulncheck.json"
converted="${RUNNER_TEMP}/govulncheck-converted.sarif"
sarif="${RUNNER_TEMP}/govulncheck.sarif"
status=0
{
  timeout --signal=TERM --kill-after=30s 10m \
    "$GOVULNCHECK" -db=https://vuln.go.dev -format=json ./... >"$messages" &&
    timeout --signal=TERM --kill-after=30s 1m "$GOVULNCHECK" -mode=convert -format=sarif <"$messages" >"$converted" &&
    jq --slurpfile messages "$messages" '.runs[0].properties.findings = [$messages[].finding | values]' "$converted" >"$sarif"
} || status=$?

echo "exit-code=$status" >>"$GITHUB_OUTPUT"
echo "sarif=$sarif" >>"$GITHUB_OUTPUT"
