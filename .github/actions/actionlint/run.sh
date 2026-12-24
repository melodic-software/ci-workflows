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

# shellcheck source=../download-standards/lib.sh
source "$here/../download-standards/lib.sh"
own_config=.github/actionlint.yaml
if [[ ! -e .github/actionlint.yaml && -e .github/actionlint.yml ]]; then
  own_config=.github/actionlint.yml
fi
base_names=()
if [[ -z "${CONFIG_FILE// /}" ]]; then
  CONFIG_FILE="$own_config"
  base_names=(.github/actionlint.yaml .github/actionlint.yml)
fi
standards_check_base "$CONFIG_FILE" "$own_config" .github/actionlint.yaml "${base_names[@]}"
CONFIG_FILE="$(standards_config "$CONFIG_FILE" "$own_config" .github/actionlint.yaml)"

args=(-config-file "$CONFIG_FILE")
if [[ "$COLOR" == "true" ]]; then
  args+=(-color)
fi
paths=()
read -r -d '' -a paths <<<"$PATHS" || true
status=0
actionlint "${args[@]}" "${paths[@]}" || status=$?
if [[ ${#paths[@]} -eq 0 ]]; then
  bash "$here/../../scripts/composite-run-shellcheck.sh" || status=1
fi
exit "$status"
