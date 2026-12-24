#!/usr/bin/env bash
set -euo pipefail

: "${BASE_REF?}"

bash "$(dirname -- "${BASH_SOURCE[0]}")/../check-max-file-lines/run.sh" fetch || {
  echo "::error::resolve-run-checks-options: cannot fetch the base branch $BASE_REF. A change may not be judged by its own check settings alone, so this run stops. Fix: re-run the job; if it fails again, correct the cause named above. Not a fix: editing automation.json or emptying base-ref." >&2
  exit 1
}
