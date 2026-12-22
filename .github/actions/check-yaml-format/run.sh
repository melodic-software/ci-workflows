#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

CONFIG_FILE="${CONFIG_FILE:-}"
STANDARDS_REF="${STANDARDS_REF:-main}"
PATHS="${PATHS:-}"
here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../_shared/prepend-ci-bin.sh
source "$here/../_shared/prepend-ci-bin.sh"

if [[ -z "${CONFIG_FILE// /}" ]]; then
  for candidate in .yamlfmt.yaml .yamlfmt.yml .yamlfmt; do
    if [[ -f "$candidate" ]]; then
      CONFIG_FILE="$candidate"
      break
    fi
  done
fi

if [[ -z "${CONFIG_FILE// /}" ]]; then
  # shellcheck source=../download-standards/lib.sh
  source "$here/../download-standards/lib.sh"
  CONFIG_FILE="$(standards_config .yamlfmt.yaml .yamlfmt.yaml components/yamlfmt/.yamlfmt.yaml)"
fi

targets=()
if [[ -n "${PATHS// /}" ]]; then
  read -r -d '' -a targets <<<"$PATHS" || true
else
  for default_dir in .github/workflows .github/actions; do
    if [[ -d "$default_dir" ]]; then
      targets+=("$default_dir")
    fi
  done
fi

if [[ ${#targets[@]} -eq 0 ]]; then
  echo "yamlfmt: no target paths found; skipping."
  exit 0
fi

args=(-lint)
if [[ -n "${CONFIG_FILE// /}" ]]; then
  args+=(-conf "$CONFIG_FILE")
fi

yamlfmt "${args[@]}" "${targets[@]}"
