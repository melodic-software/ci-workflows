#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

status="${ARM_STATUS:-${ENQUEUE_STATUS:-${MERGE_STATUS:-${DEQUEUE_STATUS:-${DISARM_STATUS:-${EVAL_STATUS:-${PREFLIGHT_STATUS:-skipped}}}}}}}"
printf 'status=%s\n' "$status" >>"$GITHUB_OUTPUT"
