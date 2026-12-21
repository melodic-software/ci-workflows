#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
key_script="$script_dir/compute-cache-key.mjs"
node_bin=""

check_system_node() {
  local bin=$1 real_bin real_ws ver major
  node_bin=""
  [[ -x $bin && $bin != */mise/shims/* ]] || return 0
  real_bin=$(readlink -f "$bin" 2>/dev/null || true)
  [[ -n $real_bin && -x $real_bin && ${real_bin##*/} != mise ]] || return 0
  if [[ -n ${GITHUB_WORKSPACE:-} ]]; then
    real_ws=$(readlink -f "$GITHUB_WORKSPACE" 2>/dev/null || printf '%s' "$GITHUB_WORKSPACE")
    real_ws=${real_ws%/}
    if [[ -n $real_ws && ($real_bin == "$real_ws" || $real_bin == "$real_ws"/*) ]]; then
      return 0
    fi
  fi
  ver=$(cd "${RUNNER_TEMP:-/tmp}" && "$real_bin" --version 2>/dev/null || true)
  ver=${ver#v}
  if [[ $ver =~ ^([0-9]+)\.[0-9]+\.[0-9]+([+-].*)?$ ]]; then
    major=${BASH_REMATCH[1]}
    if ((major >= 18)); then
      node_bin=$real_bin
    fi
  fi
}

find_system_node() {
  local current="" search_dir pinned="" version_file="" mise_base mise_node_root dir
  if current=$(command -v node 2>/dev/null) && [[ $current != */mise/shims/node ]]; then
    check_system_node "$current"
    if [[ -n $node_bin ]]; then
      return 0
    fi
  fi

  search_dir=$script_dir
  while [[ $search_dir != / ]]; do
    if [[ -r $search_dir/.node-version ]]; then
      version_file="$search_dir/.node-version"
      break
    fi
    search_dir=$(dirname "$search_dir")
  done
  if [[ -r $version_file ]]; then
    pinned=$(tr -d '[:space:]' <"$version_file")
    pinned=${pinned#v}
  fi

  local -a candidate_dirs=()
  local node_arch=""
  case "${RUNNER_ARCH:-}" in
    X64) node_arch=x64 ;;
    ARM64) node_arch=arm64 ;;
    "")
      if command -v uname >/dev/null 2>&1; then
        case "$(uname -m 2>/dev/null || true)" in
          x86_64 | amd64) node_arch=x64 ;;
          aarch64 | arm64) node_arch=arm64 ;;
          *) ;;
        esac
      fi
      ;;
    *) ;;
  esac
  if [[ -n ${RUNNER_TOOL_CACHE:-} && -n $pinned && -n $node_arch && -f "$RUNNER_TOOL_CACHE/node/$pinned/$node_arch.complete" ]]; then
    candidate_dirs+=("$RUNNER_TOOL_CACHE/node/$pinned/$node_arch/bin")
  fi

  local -a mise_bases=()
  if [[ -n ${XDG_DATA_HOME:-} ]]; then
    mise_bases+=("$XDG_DATA_HOME")
  fi
  if [[ -n ${HOME:-} ]]; then
    mise_bases+=("$HOME/.local/share")
  fi
  mise_bases+=("/usr/local/share")

  shopt -s nullglob
  for mise_base in "${mise_bases[@]}"; do
    mise_node_root="$mise_base/mise/installs/node"
    [[ -d $mise_node_root ]] || continue
    if [[ -n $pinned && -d "$mise_node_root/$pinned/bin" ]]; then
      candidate_dirs+=("$mise_node_root/$pinned/bin")
    fi
    local -a version_bins=("$mise_node_root"/*/bin)
    if ((${#version_bins[@]} > 0)); then
      local sort_cmd=""
      if command -v sort >/dev/null 2>&1; then
        sort_cmd="sort"
      elif [[ -x /usr/bin/sort ]]; then
        sort_cmd="/usr/bin/sort"
      fi
      if [[ -n $sort_cmd ]]; then
        local -a sorted_bins=()
        mapfile -t sorted_bins < <(printf '%s\n' "${version_bins[@]}" | "$sort_cmd" -rV)
        for dir in "${sorted_bins[@]}"; do
          candidate_dirs+=("$dir")
        done
      else
        local i
        for ((i = ${#version_bins[@]} - 1; i >= 0; i--)); do
          candidate_dirs+=("${version_bins[$i]}")
        done
      fi
    fi
  done
  shopt -u nullglob

  candidate_dirs+=("/usr/local/bin" "/usr/bin")

  for dir in "${candidate_dirs[@]}"; do
    check_system_node "$dir/node"
    if [[ -n $node_bin ]]; then
      return 0
    fi
  done
  return 0
}

find_system_node
if [[ -n $node_bin ]]; then
  exec "$node_bin" "$key_script"
fi

ensure_script="$script_dir/../setup-pinned-node/ensure-node.sh"
if [[ -f $ensure_script ]]; then
  bash "$ensure_script"
  if [[ -n ${GITHUB_PATH:-} && -r ${GITHUB_PATH:-} ]]; then
    while IFS= read -r path_dir; do
      [[ -n $path_dir ]] || continue
      check_system_node "$path_dir/node"
      if [[ -n $node_bin ]]; then
        exec "$node_bin" "$key_script"
      fi
    done < <(tac "$GITHUB_PATH" 2>/dev/null || cat "$GITHUB_PATH")
  fi
  find_system_node
  if [[ -n $node_bin ]]; then
    exec "$node_bin" "$key_script"
  fi
fi

echo "::warning::setup-check-tool-cache: no verified system Node available; skipping shared tool cache key computation" >&2
if [[ -n ${GITHUB_OUTPUT:-} ]]; then
  printf 'cache-key=\nrestore-prefix=\nmanifest-hash=\n' >>"$GITHUB_OUTPUT"
fi
exit 0
