#!/usr/bin/env bash
set -euo pipefail

summary="$(mktemp)"
trap 'rm -f -- "$summary"' EXIT
GITHUB_STEP_SUMMARY="$summary" TEST_OUTCOME=success REPLAY_OUTCOME=failure \
  bash "$(dirname -- "${BASH_SOURCE[0]}")/report.sh"

grep -qxF "| Detector self-test | \`success\` |" "$summary"
grep -qxF "| Recorded incident replay | \`failure\` |" "$summary"
