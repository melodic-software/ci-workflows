#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
version_file=${VERSION_FILE:-}
if [[ -n "${NODE_VERSION:-}" ]]; then
  version_file=$(mktemp "${RUNNER_TEMP:-/tmp}/node-version.XXXXXX")
  printf '%s\n' "$NODE_VERSION" >"$version_file"
fi
if [[ "${ALLOW_PREINSTALLED:-false}" == "true" ]]; then
  exec bash "$script_dir/ensure-node.sh" "$version_file"
fi
exec bash "$script_dir/install-node.sh" "$version_file"
