#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

python_ok=0
check_python() {
  local bin=$1 real_bin real_ws
  python_ok=0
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
  if (cd "${RUNNER_TEMP:-/tmp}" && "$real_bin" -c 'import ensurepip, sys, venv; assert sys.version_info >= (3, 10)' >/dev/null 2>&1); then
    python_ok=1
  fi
}

if current=$(command -v python3 2>/dev/null); then
  check_python "$current"
  if ((python_ok == 1)); then
    printf 'needs-setup=false\n' >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
    exit 0
  fi
fi

declare -a candidate_dirs=()
shopt -s nullglob
if [[ -n ${RUNNER_TOOL_CACHE:-} ]]; then
  for dir in "$RUNNER_TOOL_CACHE"/Python/*/x64/bin; do
    candidate_dirs+=("$dir")
  done
fi
for base in "${XDG_DATA_HOME:-}" "${HOME:+$HOME/.local/share}" "/usr/local/share"; do
  [[ -n $base ]] || continue
  for dir in "$base"/mise/installs/python/*/bin "$base"/uv/python/*/bin; do
    candidate_dirs+=("$dir")
  done
done
shopt -u nullglob
candidate_dirs+=("/usr/local/bin" "/usr/bin")

for dir in "${candidate_dirs[@]}"; do
  check_python "$dir/python3"
  if ((python_ok == 1)); then
    if [[ -n ${GITHUB_PATH:-} ]]; then
      printf '%s\n' "$dir" >>"$GITHUB_PATH"
    fi
    printf 'needs-setup=false\n' >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
    exit 0
  fi
done

printf 'needs-setup=true\n' >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
