#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

: "${PATHS_DIR:?PATHS_DIR is required}"

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
files=("$PATHS_DIR"/pr-*)
if ((${#files[@]} == 0)); then
  echo "::error::no pull request file lists under $PATHS_DIR"
  exit 1
fi
status=0
for file in "${files[@]}"; do
  CHANGED_PATHS_FILE="$file" SUBJECT="Pull request #${file##*/pr-}" \
    bash "$here/run.sh" || status=1
done
exit "$status"
