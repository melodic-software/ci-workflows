#!/usr/bin/env bash
set -euo pipefail

CONFIG="${CONFIG:?CONFIG is required}"
VERSION="${VERSION:?VERSION is required}"
WARNINGS_AS_ERRORS="${WARNINGS_AS_ERRORS:-}"
PATHS="${PATHS:-}"

if [[ ! -e "$CONFIG" ]]; then
  echo "::error::pyright: config path not found: $CONFIG. Fix: correct the config path that the calling workflow passes to this step, or commit the file there. Not a fix: an empty file at that path."
  exit 2
fi
warn=()
if [[ "$WARNINGS_AS_ERRORS" == "true" ]]; then
  warn=(--warnings)
fi
paths=()
read -r -d '' -a paths <<<"$PATHS" || true
uvx "pyright@${VERSION}" "${warn[@]}" -p "$CONFIG" "${paths[@]}"
