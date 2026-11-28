#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
CONFIG="${CONFIG:?}"
EXCLUDE="${EXCLUDE:-}"
GLOBS="${GLOBS:?}"

if [[ $CONFIG == lychee.toml ]]; then
  checkout="$(bash "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/checkout.sh")" || exit 2
  if [[ ! -f $checkout/lychee.toml ]]; then
    echo "::error::melodic-software/standards at ${checkout##*/} has no lychee.toml" >&2
    exit 2
  fi
  configs=("$checkout/lychee.toml")
  if [[ -e $CONFIG || -L $CONFIG ]]; then
    configs+=("$CONFIG")
  fi
elif [[ -e $CONFIG || -L $CONFIG ]]; then
  configs=("$CONFIG")
else
  echo "::error::config file not found: $CONFIG" >&2
  exit 2
fi
echo "lychee-offline: config ${configs[*]}"

args=(--offline --no-progress)
for c in "${configs[@]}"; do
  args+=(--config "$c")
done
set -f
for e in $EXCLUDE; do
  args+=(--exclude-path "$e")
done
set +f
globs=()
read -r -d '' -a globs <<<"$GLOBS" || true
lychee "${args[@]}" "${globs[@]}"
