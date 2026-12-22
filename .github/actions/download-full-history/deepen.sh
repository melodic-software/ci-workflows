#!/usr/bin/env bash
set -euo pipefail

FETCH_BASE="${FETCH_BASE:-}"
FETCH_TOKEN="${FETCH_TOKEN:-}"
FULL_BLOBS="${FULL_BLOBS:-false}"
REPO_VISIBILITY="${REPO_VISIBILITY:-private}"

if [[ -n "$FETCH_TOKEN" ]]; then
  header="$(printf 'x-access-token:%s' "$FETCH_TOKEN" | base64 | tr -d '\n')"
  echo "::add-mask::$header"
  unset FETCH_TOKEN
  export GIT_CONFIG_COUNT=1
  export GIT_CONFIG_KEY_0="http.https://github.com/.extraheader"
  export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $header"
fi

if [[ "$FULL_BLOBS" == "true" ]] && git config --unset-all remote.origin.partialclonefilter; then
  git fetch --no-tags --refetch origin
fi

if [[ "$(git rev-parse --is-shallow-repository)" == "true" ]]; then
  if [[ "$REPO_VISIBILITY" == "public" && "$FULL_BLOBS" != "true" ]]; then
    git fetch --prune --unshallow --no-tags --filter=blob:none
  else
    git fetch --prune --unshallow --no-tags
  fi
fi

if [[ -n "$FETCH_BASE" ]]; then
  git fetch --no-tags origin "${FETCH_BASE}:refs/remotes/origin/${FETCH_BASE}"
fi
