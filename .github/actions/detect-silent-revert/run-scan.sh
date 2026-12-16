#!/usr/bin/env bash
set -euo pipefail

: "${SCRIPT_PATH:?SCRIPT_PATH is required}"
: "${SCAN_MODE:?SCAN_MODE is required}"
: "${SCAN_TARGET:?SCAN_TARGET is required}"

if [[ "$SCAN_MODE" == "commit" ]]; then
  bash "$SCRIPT_PATH" --commit "$SCAN_TARGET"
else
  bash "$SCRIPT_PATH" "$SCAN_TARGET"
fi
