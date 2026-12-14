#!/usr/bin/env bash
set -euo pipefail

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
deps_dir="$(bash "${action_dir}/ensure-runtime-deps.sh")"
if [[ -n "$deps_dir" ]]; then
  export AUTOMATION_CORE_DEPS_DIR="$deps_dir"
  export NODE_PATH="${deps_dir}/node_modules${NODE_PATH:+:${NODE_PATH}}"
fi

exec node "${action_dir}/cli.ts" "$@"
