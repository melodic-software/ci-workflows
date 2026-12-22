#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../_shared/prepend-ci-bin.sh
source "$here/../_shared/prepend-ci-bin.sh"
if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _merged_opts="$(node "$here/../../scripts/merge-action-options.mts" --shell \
    --map 'paths=PATHS=' \
    --map 'config-file=CONFIG_FILE=' \
    --map 'standards-ref=STANDARDS_REF=main' \
    --map 'color=COLOR=true')"
  eval "$_merged_opts"
fi
CONFIG_FILE="${CONFIG_FILE:-}"
STANDARDS_REF="${STANDARDS_REF:-main}"
COLOR="${COLOR:-true}"
PATHS="${PATHS:-}"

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
