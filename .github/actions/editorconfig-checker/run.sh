#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=../_shared/prepend-ci-bin.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/prepend-ci-bin.sh"
# shellcheck source=../download-standards/lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/lib.sh"
CONFIG="${CONFIG:-.editorconfig-checker.json}"
standards_check_base "$CONFIG" .editorconfig-checker.json .editorconfig-checker.json
CONFIG="$(standards_config "$CONFIG" .editorconfig-checker.json .editorconfig-checker.json)"
args=(-config "$CONFIG")
EXCLUDE="${EXCLUDE:-}"
FORMAT="${FORMAT:-}"
PATHS="${PATHS:-}"
if [[ -n "${EXCLUDE// /}" ]]; then
  args+=(-exclude "$EXCLUDE")
fi
if [[ -n "${FORMAT// /}" ]]; then
  args+=(-format "$FORMAT")
fi
paths=()
read -r -d '' -a paths <<<"$PATHS" || true
editorconfig-checker "${args[@]}" "${paths[@]}"
