#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
version_file=${VERSION_FILE:-}
if [[ -n "${NODE_VERSION:-}" ]]; then
  if [[ ! $NODE_VERSION =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "::error::setup-pinned-node: the node-version input must be an exact X.Y.Z version, not '$NODE_VERSION'. Fix: pass all three numbers, or leave the input empty to use a version file. A range, a major version or an alias such as lts/* is not a fix."
    exit 1
  fi
  version_file=$(mktemp "${RUNNER_TEMP:-/tmp}/node-version.XXXXXX")
  printf '%s\n' "$NODE_VERSION" >"$version_file"
fi
if [[ "${ALLOW_PREINSTALLED:-false}" == "true" ]]; then
  exec bash "$script_dir/ensure-node.sh" "$version_file"
fi
exec bash "$script_dir/install-node.sh" "$version_file"
