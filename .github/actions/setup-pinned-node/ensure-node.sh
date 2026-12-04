#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
version_file=${1:-$script_dir/../../../.node-version}

node_is_supported=0
node_checked_version=""
check_node() {
  local bin=$1 ver major minor
  node_is_supported=0
  node_checked_version=""
  [[ -x $bin ]] || return 0
  ver=$("$bin" --version 2>/dev/null || true)
  ver=${ver#v}
  if [[ $ver =~ ^([0-9]+)\.([0-9]+)\.[0-9]+([+-].*)?$ ]]; then
    major=${BASH_REMATCH[1]}
    minor=${BASH_REMATCH[2]}
    if ((major > 20 || (major == 20 && minor >= 11))); then
      node_is_supported=1
      node_checked_version=$ver
    fi
  fi
}

if current=$(command -v node 2>/dev/null); then
  check_node "$current"
  if ((node_is_supported == 1)); then
    exit 0
  fi
fi

declare -a candidate_dirs=()
if [[ -n ${RUNNER_TOOL_CACHE:-} && -r $version_file ]]; then
  pinned=$(tr -d '[:space:]' <"$version_file")
  pinned=${pinned#v}
  if [[ -n $pinned && -f "$RUNNER_TOOL_CACHE/node/$pinned/x64.complete" ]]; then
    candidate_dirs+=("$RUNNER_TOOL_CACHE/node/$pinned/x64/bin")
  fi
fi
if [[ -n ${XDG_DATA_HOME:-} ]]; then
  candidate_dirs+=("$XDG_DATA_HOME/mise/shims")
fi
if [[ -n ${HOME:-} ]]; then
  candidate_dirs+=("$HOME/.local/share/mise/shims" "$HOME/.local/bin")
fi
candidate_dirs+=("/usr/local/share/mise/shims" "/usr/local/bin")

for dir in "${candidate_dirs[@]}"; do
  check_node "$dir/node"
  if ((node_is_supported == 1)); then
    echo "Using preinstalled node (v$node_checked_version) @ $dir"
    if [[ -n ${GITHUB_PATH:-} ]]; then
      printf '%s\n' "$dir" >>"$GITHUB_PATH"
    fi
    exit 0
  fi
done

exec bash "$script_dir/install-node.sh" "$version_file"
