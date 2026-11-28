#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
GLOBS="${GLOBS:?}"
CONFIG="${CONFIG:?}"
ANNOTATIONS="${ANNOTATIONS:-true}"
VERSION="${VERSION:?}"
MATCHER="${MATCHER:-}"

if [[ $CONFIG == .markdownlint-cli2.jsonc ]]; then
  checkout="$(bash "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/checkout.sh")" || exit 2
  if [[ ! -f $checkout/.markdownlint-cli2.jsonc ]]; then
    echo "::error::melodic-software/standards at ${checkout##*/} has no .markdownlint-cli2.jsonc" >&2
    exit 2
  fi
  CONFIG="$checkout/.markdownlint-cli2.jsonc"
elif [[ ! -e $CONFIG && ! -L $CONFIG ]]; then
  echo "::error::config file not found: $CONFIG" >&2
  exit 2
fi
echo "markdownlint: config $CONFIG"

if [[ "$ANNOTATIONS" == "true" ]]; then echo "::add-matcher::$MATCHER"; fi
rc=0
globs=()
read -r -d '' -a globs <<<"$GLOBS" || true
npx --yes "markdownlint-cli2@$VERSION" --config "$CONFIG" "${globs[@]}" || rc=$?
if [[ "$ANNOTATIONS" == "true" ]]; then echo "::remove-matcher owner=markdownlint-cli2::"; fi
exit $rc
