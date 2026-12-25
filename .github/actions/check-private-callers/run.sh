#!/usr/bin/env bash
set -euo pipefail

: "${TARGET_DIR:?TARGET_DIR is required}"
: "${TARGET_REPOSITORY:?TARGET_REPOSITORY is required}"
: "${BASE_REF:?BASE_REF is required}"

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if ! git -C "$TARGET_DIR" rev-parse --verify "${BASE_REF}^{commit}" >/dev/null 2>&1; then
  git -C "$TARGET_DIR" fetch --no-tags --depth=1 origin "$BASE_REF"
  BASE_REF="FETCH_HEAD"
fi

node "$here/../../scripts/check-private-callers.cjs" "$BASE_REF" "HEAD" "$TARGET_REPOSITORY"
