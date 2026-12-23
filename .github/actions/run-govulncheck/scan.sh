#!/usr/bin/env bash
set -euo pipefail

: "${GOVULNCHECK:?}" "${RUNNER_TEMP:?}" "${GITHUB_OUTPUT:?}"

findings="${RUNNER_TEMP}/govulncheck.json"
sarif="${RUNNER_TEMP}/govulncheck.sarif"
status=0
{
  timeout --signal=TERM --kill-after=30s 10m \
    "$GOVULNCHECK" -db=https://vuln.go.dev -format=json ./... >"$findings" &&
    timeout --signal=TERM --kill-after=30s 1m "$GOVULNCHECK" -mode=convert -format=sarif <"$findings" >"$sarif"
} || status=$?

{
  echo "exit-code=$status"
  echo "findings=$findings"
  echo "sarif=$sarif"
} >>"$GITHUB_OUTPUT"
