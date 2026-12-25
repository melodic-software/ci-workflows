#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

status="${DEPENDABOT_STATUS:-${ARM_STATUS:-${ENQUEUE_STATUS:-${MERGE_STATUS:-${DEQUEUE_STATUS:-${DISARM_STATUS:-${EVAL_STATUS:-${PREFLIGHT_STATUS:-skipped}}}}}}}}"
reason="${DEPENDABOT_REASON:-${EVAL_REASON:-${PREFLIGHT_REASON:-}}}"
printf 'status=%s\n' "$status" >>"$GITHUB_OUTPUT"
if [[ -n "$reason" ]]; then
  printf 'reason=%s\n' "$reason" >>"$GITHUB_OUTPUT"
fi
