#!/usr/bin/env bash
set -euo pipefail

PATHS="${PATHS:-.}"
: "${CONFIG:?}"
EXCLUDE="${EXCLUDE:-}"
VERSION="${VERSION:-$(sed -nE 's/^ruff==([^ ]+) .*/\1/p' "${BASH_SOURCE[0]%/*}/ruff-requirements.txt")}"
: "${VERSION:?}"

if [[ ! -f "$CONFIG" ]]; then
  echo "::error::ruff: config file not found: $CONFIG. Fix: correct the config path that the calling workflow passes to this step, or commit the file there. Not a fix: an empty file at that path."
  exit 2
fi

args=(--config "$CONFIG")
target_version="$(node "${BASH_SOURCE[0]%/*}/target-version.mjs")"
if [[ -n "$target_version" ]]; then
  args+=(--target-version "$target_version")
fi
if [[ -n "${EXCLUDE// /}" ]]; then
  quoted=()
  set -f
  for e in $EXCLUDE; do quoted+=("'$e'"); done
  set +f
  IFS=,
  joined="${quoted[*]}"
  unset IFS
  args+=(--config "extend-exclude=[$joined]")
fi

paths=()
read -r -d '' -a paths <<<"$PATHS" || true
rc=0
uvx "ruff@${VERSION}" check "${paths[@]}" "${args[@]}" --output-format=github || rc=1
uvx "ruff@${VERSION}" format --check "${paths[@]}" "${args[@]}" || rc=1
exit "$rc"
