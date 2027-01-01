#!/usr/bin/env bash
set -euo pipefail

: "${GH_TOKEN:?}" "${GITHUB_SERVER_URL:?}" "${MERGE_BASE:?}"

basic="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
echo "::add-mask::$basic"
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0="http.$GITHUB_SERVER_URL/.extraheader"
export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"

timeout 300 git fetch --quiet --no-tags --no-recurse-submodules --depth=1 origin "$MERGE_BASE"
