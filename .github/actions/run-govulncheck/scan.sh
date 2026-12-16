#!/usr/bin/env bash
set -euo pipefail

: "${GOVULNCHECK:?}" "${RUNNER_TEMP:?}" "${GITHUB_OUTPUT:?}"

sarif="${RUNNER_TEMP}/govulncheck.sarif"
set +e
timeout --signal=TERM --kill-after=30s 10m \
  "$GOVULNCHECK" -db=https://vuln.go.dev -format=sarif ./... >"$sarif"
status=$?
set -e

echo "exit-code=$status" >>"$GITHUB_OUTPUT"
echo "sarif=$sarif" >>"$GITHUB_OUTPUT"
