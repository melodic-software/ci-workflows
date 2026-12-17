#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${ALLOW_PREINSTALLED:-false}" == "true" ]]; then
  exec bash "$script_dir/ensure-node.sh" "${VERSION_FILE:-}"
fi
exec bash "$script_dir/install-node.sh" "${VERSION_FILE:-}"
