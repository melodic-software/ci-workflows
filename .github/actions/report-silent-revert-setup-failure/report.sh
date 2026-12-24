#!/usr/bin/env bash
set -euo pipefail

: "${TEST_OUTCOME?}" "${REPLAY_OUTCOME?}" "${GITHUB_STEP_SUMMARY?}"

{
  printf '### Silent-Revert Canary\n\n| Check | Result |\n| --- | --- |\n'
  printf "| Detector self-test | \`%s\` |\n| Recorded incident replay | \`%s\` |\n" "$TEST_OUTCOME" "$REPLAY_OUTCOME"
} >>"$GITHUB_STEP_SUMMARY"
