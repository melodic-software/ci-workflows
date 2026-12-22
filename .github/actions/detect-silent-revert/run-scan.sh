#!/usr/bin/env bash
set -euo pipefail

: "${SCRIPT_PATH:?SCRIPT_PATH is required}"
: "${SCAN_MODE:?SCAN_MODE is required}"
: "${SCAN_TARGET:?SCAN_TARGET is required}"

if [[ ! -f "$SCRIPT_PATH" ]]; then
  if [[ "$SCRIPT_PATH" == "scripts/check-silent-revert.sh" ]]; then
    echo "detect-silent-revert: default detector ${SCRIPT_PATH} not present in repository; skipping gracefully."
    exit 0
  fi
  echo "::error::Configured silent-revert detector script not found: ${SCRIPT_PATH}"
  exit 1
fi

if [[ "$SCAN_MODE" == "commit" ]]; then
  bash "$SCRIPT_PATH" --commit "$SCAN_TARGET"
else
  bash "$SCRIPT_PATH" "$SCAN_TARGET"
fi
