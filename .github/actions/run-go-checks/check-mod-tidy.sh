#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf '::error::%s\n' "$*" >&2
  exit 2
}

if [[ -e go.sum || -L go.sum ]]; then
  [[ -f go.sum && ! -L go.sum ]] || fail "go.sum must be a regular reviewed file when present"
fi

set +e
diff_output="$(GOWORK=off go mod tidy -diff)"
status=$?
set -e

if ((status == 0)); then
  printf 'Go module metadata is tidy.\n'
elif [[ -n "$diff_output" ]]; then
  printf '::error::go.mod or go.sum requires go mod tidy:\n%s\n' "$diff_output" >&2
  exit 1
else
  fail "go mod tidy -diff execution failed with status $status; rerun after resolving infrastructure, module, or Go toolchain (>=1.23, for the -diff flag) errors"
fi
