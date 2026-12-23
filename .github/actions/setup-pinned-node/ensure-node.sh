#!/usr/bin/env bash
set -euo pipefail

find_node_version_file() {
  local search_dir=$1
  version_file=""
  while [[ $search_dir != / ]]; do
    if [[ -r $search_dir/.node-version ]]; then
      version_file="$search_dir/.node-version"
      break
    fi
    search_dir=$(dirname "$search_dir")
  done
}

read_pinned_version() {
  pinned=""
  if [[ -r $version_file ]]; then
    pinned=$(tr -d '[:space:]' <"$version_file")
    pinned=${pinned#v}
  fi
}

check_floor() {
  local version=$1 floor=$2 i
  local -a have want
  IFS=. read -r -a have <<<"${version%%[-+]*}"
  IFS=. read -r -a want <<<"$floor"
  floor_met=true
  for i in "${!want[@]}"; do
    if ((10#${have[i]} > 10#${want[i]})); then
      return 0
    elif ((10#${have[i]} < 10#${want[i]})); then
      floor_met=false
      return 0
    fi
  done
  if [[ ${#want[@]} -eq 3 && ${version%%+*} == *-* ]]; then
    floor_met=false
  fi
}

declare -A refused_nodes=()

check_node() {
  local bin=$1 floor=$2 real_bin real_ws ver
  node_checked_bin=""
  node_checked_version=""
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
  [[ -z ${refused_nodes[$real_bin]:-} ]] || return 0
  ver=$(cd "${RUNNER_TEMP:-/tmp}" && "$real_bin" --version 2>/dev/null || true)
  ver=${ver#v}
  [[ $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-].*)?$ ]] || return 0
  check_floor "$ver" "$floor"
  if [[ $floor_met == true ]]; then
    node_checked_bin=$real_bin
    node_checked_version=$ver
  else
    refused_nodes[$real_bin]=$ver
    echo "Skipping preinstalled node (v$ver) @ $real_bin: below the required v$floor"
  fi
}

check_path_node() {
  local floor=$1 current
  node_checked_bin=""
  if current=$(command -v node 2>/dev/null) && [[ $current != */mise/shims/node ]]; then
    check_node "$current" "$floor"
  fi
}

collect_candidate_dirs() {
  candidate_dirs=()
  local mise_base mise_node_root sort_cmd i
  local -a version_bins sorted_bins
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
    version_bins=("$mise_node_root"/*/bin)
    if ((${#version_bins[@]} > 0)); then
      sort_cmd=""
      if command -v sort >/dev/null 2>&1; then
        sort_cmd="sort"
      elif [[ -x /usr/bin/sort ]]; then
        sort_cmd="/usr/bin/sort"
      fi
      if [[ -n $sort_cmd ]]; then
        mapfile -t sorted_bins < <(printf '%s\n' "${version_bins[@]}" | "$sort_cmd" -rV)
        candidate_dirs+=("${sorted_bins[@]}")
      else
        for ((i = ${#version_bins[@]} - 1; i >= 0; i--)); do
          candidate_dirs+=("${version_bins[$i]}")
        done
      fi
    fi
  done
  shopt -u nullglob
}

check_candidate_dirs() {
  local floor=$1 dir
  for dir in "${candidate_dirs[@]}"; do
    check_node "$dir/node" "$floor"
    if [[ -n $node_checked_bin ]]; then
      node_checked_dir=$dir
      return 0
    fi
  done
}

[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
version_file=${1:-}
if [[ -z $version_file ]]; then
  find_node_version_file "$script_dir"
fi
read_pinned_version
floor=24
if [[ -r $version_file ]]; then
  if [[ ! $pinned =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    exec bash "$script_dir/install-node.sh" "$version_file"
  fi
  check_floor "$pinned" "$floor"
  if [[ $floor_met == true ]]; then
    floor=$pinned
  fi
fi

check_path_node "$floor"
if [[ -n $node_checked_bin ]]; then
  echo "Using preinstalled node (v$node_checked_version) @ ${node_checked_bin%/*}"
  exit 0
fi

collect_candidate_dirs
candidate_dirs+=("/usr/local/bin")
check_candidate_dirs "$floor"
if [[ -n $node_checked_bin ]]; then
  echo "Using preinstalled node (v$node_checked_version) @ $node_checked_dir"
  if [[ -n ${GITHUB_PATH:-} ]]; then
    printf '%s\n' "$node_checked_dir" >>"$GITHUB_PATH"
  fi
  exit 0
fi

exec bash "$script_dir/install-node.sh" "$version_file"
