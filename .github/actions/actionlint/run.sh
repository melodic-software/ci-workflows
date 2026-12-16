#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

CONFIG_FILE="${CONFIG_FILE:-}"
STANDARDS_REF="${STANDARDS_REF:-main}"
COLOR="${COLOR:-true}"
PATHS="${PATHS:-}"
here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if [[ -z "${CONFIG_FILE// /}" && ! -e .github/actionlint.yaml && ! -e .github/actionlint.yml ]]; then
  # shellcheck source=../download-standards/lib.sh
  source "$here/../download-standards/lib.sh"
  CONFIG_FILE="$(standards_config .github/actionlint.yaml .github/actionlint.yaml .github/actionlint.yaml)"
fi

args=()
if [[ "$COLOR" == "true" ]]; then
  args+=(-color)
fi
if [[ -n "${CONFIG_FILE// /}" ]]; then
  args+=(-config-file "$CONFIG_FILE")
fi
paths=()
read -r -d '' -a paths <<<"$PATHS" || true
actionlint "${args[@]}" "${paths[@]}"
