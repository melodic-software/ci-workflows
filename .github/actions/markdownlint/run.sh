#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
GLOBS="${GLOBS:?}"
CONFIG="${CONFIG:?}"
ANNOTATIONS="${ANNOTATIONS:-true}"
VERSION="${VERSION:-}"
MATCHER="${MATCHER:-}"

action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
use_standards=false

if [[ "${CONFIG,,}" == *.cjs || "${CONFIG,,}" == *.mjs ]]; then
  echo "::error::markdownlint: refusing executable JS config file: $CONFIG; use declarative .jsonc, .json, or .yaml" >&2
  exit 2
fi

if [[ $CONFIG == .markdownlint-cli2.jsonc ]]; then
  checkout="$(bash "$action_dir/../download-standards/checkout.sh")" || exit 2
  if [[ ! -f $checkout/.markdownlint-cli2.jsonc ]]; then
    echo "::error::melodic-software/standards at ${checkout##*/} has no .markdownlint-cli2.jsonc" >&2
    exit 2
  fi
  CONFIG="$checkout/.markdownlint-cli2.jsonc"
  use_standards=true
elif [[ ! -e $CONFIG && ! -L $CONFIG ]]; then
  echo "::error::config file not found: $CONFIG. Fix: correct the config path that the calling workflow passes to this step, or commit the file there. To use the shared file from melodic-software/standards, leave that input out. Not a fix: an empty file at that path." >&2
  exit 2
fi

dynamic_config="$(
  find . \
    \( -name .git -o -name node_modules \) -prune -o \
    \( -name '.markdownlint-cli2.cjs' -o -name '.markdownlint-cli2.mjs' -o -name '.markdownlint.cjs' -o -name '.markdownlint.mjs' \) \
    -print -quit
)"
if [[ -n "$dynamic_config" ]]; then
  echo "::error::markdownlint: refusing executable JS config file in workspace: $dynamic_config; use declarative .jsonc, .json, or .yaml" >&2
  exit 2
fi

version_source='the version input'
if [[ -z $VERSION ]]; then
  VERSION="$(bash "$action_dir/version.sh")" || exit 2
  version_source='package.json of melodic-software/standards'
fi

echo "markdownlint: markdownlint-cli2 $VERSION from $version_source"
echo "markdownlint: config $CONFIG"

if [[ -n "${MARKDOWNLINT_NPM_CACHE_DIR:-}" ]]; then
  export npm_config_cache="$MARKDOWNLINT_NPM_CACHE_DIR"
elif [[ -n "${RUNNER_TEMP:-}" ]]; then
  export npm_config_cache="${RUNNER_TEMP%/}/ci-workflows-release-cache/npm-cache"
fi
if [[ -n "${npm_config_cache:-}" ]]; then
  mkdir -p -- "$npm_config_cache"
fi

isolated_user_npmrc="$(mktemp)"
isolated_global_npmrc="$(mktemp)"
trap 'rm -f -- "$isolated_user_npmrc" "$isolated_global_npmrc"' EXIT
printf 'ignore-scripts=true\nregistry=https://registry.npmjs.org/\n' >"$isolated_user_npmrc"
printf 'ignore-scripts=true\nregistry=https://registry.npmjs.org/\n' >"$isolated_global_npmrc"
export npm_config_ignore_scripts=true
export npm_config_userconfig="$isolated_user_npmrc"
export npm_config_globalconfig="$isolated_global_npmrc"
export npm_config_registry="https://registry.npmjs.org/"

if [[ "$ANNOTATIONS" == "true" ]]; then echo "::add-matcher::$MATCHER"; fi
rc=0
globs=()
read -r -d '' -a globs <<<"$GLOBS" || true
has_root_options=false
for candidate in .markdownlint-cli2.jsonc .markdownlint-cli2.yaml; do
  if [[ -f "$candidate" ]]; then
    has_root_options=true
    break
  fi
done
# markdownlint-cli2 replaces top-level `overrides` arrays across config layers; preserve standards'
# overrides behind the repo's when both declare them: https://github.com/melodic-software/standards/issues/1218
if [[ "$use_standards" == "true" && "$has_root_options" == "true" ]] && grep -q '"overrides"' "$CONFIG"; then
  npx --yes --ignore-scripts --package="markdownlint-cli2@$VERSION" -- \
    node "$action_dir/run-merged-overrides.mjs" --config "$CONFIG" -- "${globs[@]}" || rc=$?
else
  npx --yes --ignore-scripts "markdownlint-cli2@$VERSION" --config "$CONFIG" "${globs[@]}" || rc=$?
fi
if [[ "$ANNOTATIONS" == "true" ]]; then echo "::remove-matcher owner=markdownlint-cli2::"; fi
exit $rc
