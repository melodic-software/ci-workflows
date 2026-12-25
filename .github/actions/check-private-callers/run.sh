#!/usr/bin/env bash
set -euo pipefail

: "${TARGET_DIR:?TARGET_DIR is required}"
: "${TARGET_REPOSITORY:?TARGET_REPOSITORY is required}"
: "${BASE_REF:?BASE_REF is required}"

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if [[ "${CALLER_VISIBILITY:-}" != "private" ]]; then
  echo "::error::check-private-callers must run only from a private hub repository."
  exit 1
fi

if [[ -n "${PRIVATE_REPOSITORIES:-}" ]]; then
  while IFS= read -r repo; do
    [[ -n "$repo" ]] && printf '::add-mask::%s\n' "$repo"
  done < <(printf '%s\n' "$PRIVATE_REPOSITORIES" | tr ', \t' '\n')
fi

if git -C "$TARGET_DIR" rev-parse --verify "refs/remotes/origin/${BASE_REF}^{commit}" >/dev/null 2>&1; then
  BASE_REF="refs/remotes/origin/${BASE_REF}"
elif ! git -C "$TARGET_DIR" rev-parse --verify "${BASE_REF}^{commit}" >/dev/null 2>&1; then
  git -C "$TARGET_DIR" fetch --no-tags origin "$BASE_REF"
  BASE_REF="FETCH_HEAD"
fi

node "$here/../../scripts/check-private-callers.cjs" "$BASE_REF" "HEAD" "$TARGET_REPOSITORY"
