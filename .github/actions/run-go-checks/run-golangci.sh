#!/usr/bin/env bash
set -euo pipefail

: "${CONFIG:?}" "${GOLANGCI_LINT:?}"

"$GOLANGCI_LINT" config verify --config "$CONFIG"
set +e
"$GOLANGCI_LINT" run --config "$CONFIG" --timeout=10m \
  --issues-exit-code=42 --max-issues-per-linter=0 \
  --max-same-issues=0 ./...
status=$?
set -e

case "$status" in
  0) ;;
  42)
    echo "::error::golangci-lint reported the findings above for GOOS=$(go env GOOS). Fix the code at each location. A nolint directive, an exclusion or a disabled linter in $CONFIG is not a fix."
    exit 1
    ;;
  *)
    echo "::error::golangci-lint execution failed with status $status; rerun after resolving infrastructure/configuration."
    exit 2
    ;;
esac
