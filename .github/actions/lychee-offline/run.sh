#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit
# shellcheck source=../download-standards/lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/lib.sh"
CONFIG="${CONFIG:?}"
EXCLUDE="${EXCLUDE:-}"
GLOBS="${GLOBS:?}"

if [[ $CONFIG == lychee.toml ]]; then
  standards_config_file="$(standards_own_file lychee.toml)"
  configs=("$standards_config_file")
  if [[ -e $CONFIG || -L $CONFIG ]]; then
    configs+=("$CONFIG")
  fi
elif [[ -e $CONFIG || -L $CONFIG ]]; then
  configs=("$CONFIG")
else
  echo "::error::config file not found: $CONFIG. Fix: correct the config path that the calling workflow passes to this step, or commit the file there. To use the shared file from melodic-software/standards, leave that input out. Not a fix: an empty file at that path." >&2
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
