#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
key_script="$script_dir/compute-cache-key.mjs"
ensure_script="$script_dir/../setup-pinned-node/ensure-node.sh"
# shellcheck source=../setup-pinned-node/ensure-node.sh
source "$ensure_script"

find_system_node() {
  check_path_node 18
  if [[ -n $node_checked_bin ]]; then
    return 0
  fi
  find_node_version_file "$script_dir"
  read_pinned_version
  collect_candidate_dirs
  candidate_dirs+=("/usr/local/bin" "/usr/bin")
  check_candidate_dirs 18
}

find_system_node
if [[ -n $node_checked_bin ]]; then
  exec "$node_checked_bin" "$key_script"
fi

bash "$ensure_script"
if [[ -n ${GITHUB_PATH:-} && -r ${GITHUB_PATH:-} ]]; then
  while IFS= read -r path_dir; do
    [[ -n $path_dir ]] || continue
    check_node "$path_dir/node" 18
    if [[ -n $node_checked_bin ]]; then
      exec "$node_checked_bin" "$key_script"
    fi
  done < <(tac "$GITHUB_PATH" 2>/dev/null || cat "$GITHUB_PATH")
fi
find_system_node
if [[ -n $node_checked_bin ]]; then
  exec "$node_checked_bin" "$key_script"
fi

echo "::warning::setup-check-tool-cache: no verified system Node available; skipping shared tool cache key computation" >&2
if [[ -n ${GITHUB_OUTPUT:-} ]]; then
  printf 'cache-key=\nrestore-prefix=\nmanifest-hash=\n' >>"$GITHUB_OUTPUT"
fi
exit 0
