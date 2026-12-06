#!/usr/bin/env bash
set -euo pipefail

: "${BIN:?check-cached-asset: BIN is required}"
: "${SHA256:?check-cached-asset: SHA256 is required}"
: "${CACHE_DIR:?check-cached-asset: CACHE_DIR is required}"
: "${RUNNER_TEMP:?check-cached-asset: RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?check-cached-asset: GITHUB_OUTPUT is required}"

bin_dir="${RUNNER_TEMP%/}/ci-workflows/bin"
marker="${bin_dir}/.${BIN}.sha256"
cached_asset="${CACHE_DIR%/}/asset"
hit="false"

if [[ -x "${bin_dir}/${BIN}" && -f "$marker" ]] &&
  [[ "$(cat -- "$marker" 2>/dev/null || true)" == "$SHA256" ]]; then
  hit="true"
elif [[ -f "$cached_asset" ]] &&
  printf '%s  %s\n' "$SHA256" "$cached_asset" | sha256sum -c - >/dev/null 2>&1; then
  hit="true"
fi

printf 'hit=%s\n' "$hit" >>"$GITHUB_OUTPUT"
