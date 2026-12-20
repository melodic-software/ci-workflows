#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

workdir="${TSC_WORKING_DIRECTORY:-.}"
project="${TSC_PROJECT:-tsconfig.json}"

cd "$workdir"
if [[ ! -f "$project" ]]; then
  echo "::notice::check-tsc: $project not found in $workdir; skipping."
  exit 0
fi

if [[ -x node_modules/.bin/tsc ]]; then
  exec node_modules/.bin/tsc --noEmit -p "$project"
fi

if [[ -f package-lock.json ]]; then
  npm ci --ignore-scripts --no-audit --no-fund
  if [[ -x node_modules/.bin/tsc ]]; then
    exec node_modules/.bin/tsc --noEmit -p "$project"
  fi
fi

if command -v tsc >/dev/null 2>&1; then
  exec tsc --noEmit -p "$project"
fi

echo "::error::check-tsc: tsc executable not found in node_modules/.bin or PATH." >&2
exit 1
