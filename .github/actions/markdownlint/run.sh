#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
GLOBS="${GLOBS:?}"
CONFIG="${CONFIG:?}"
ANNOTATIONS="${ANNOTATIONS:-true}"
VERSION="${VERSION:?}"
MATCHER="${MATCHER:-}"

action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
use_standards=false

if [[ $CONFIG == .markdownlint-cli2.jsonc ]]; then
  checkout="$(bash "$action_dir/../download-standards/checkout.sh")" || exit 2
  if [[ ! -f $checkout/.markdownlint-cli2.jsonc ]]; then
    echo "::error::melodic-software/standards at ${checkout##*/} has no .markdownlint-cli2.jsonc" >&2
    exit 2
  fi
  CONFIG="$checkout/.markdownlint-cli2.jsonc"
  use_standards=true
elif [[ ! -e $CONFIG && ! -L $CONFIG ]]; then
  echo "::error::config file not found: $CONFIG" >&2
  exit 2
fi
echo "markdownlint: config $CONFIG"

if [[ -n "${MARKDOWNLINT_NPM_CACHE_DIR:-}" ]]; then
  export npm_config_cache="$MARKDOWNLINT_NPM_CACHE_DIR"
elif [[ -n "${RUNNER_TEMP:-}" ]]; then
  export npm_config_cache="${RUNNER_TEMP%/}/ci-workflows-release-cache/npm-cache"
fi
if [[ -n "${npm_config_cache:-}" ]]; then
  mkdir -p -- "$npm_config_cache"
fi

if [[ "$ANNOTATIONS" == "true" ]]; then echo "::add-matcher::$MATCHER"; fi
rc=0
globs=()
read -r -d '' -a globs <<<"$GLOBS" || true
has_root_options=false
for candidate in .markdownlint-cli2.jsonc .markdownlint-cli2.yaml .markdownlint-cli2.cjs .markdownlint-cli2.mjs; do
  if [[ -f "$candidate" ]]; then
    has_root_options=true
    break
  fi
done
# markdownlint-cli2 replaces top-level `overrides` arrays across config layers; preserve standards'
# overrides behind the repo's when both declare them: https://github.com/melodic-software/standards/issues/1218
if [[ "$use_standards" == "true" && "$has_root_options" == "true" ]] && grep -q '"overrides"' "$CONFIG"; then
  npx --yes --package="markdownlint-cli2@$VERSION" -- \
    node "$action_dir/run-merged-overrides.mjs" --config "$CONFIG" -- "${globs[@]}" || rc=$?
else
  npx --yes "markdownlint-cli2@$VERSION" --config "$CONFIG" "${globs[@]}" || rc=$?
fi
if [[ "$ANNOTATIONS" == "true" ]]; then echo "::remove-matcher owner=markdownlint-cli2::"; fi
exit $rc
