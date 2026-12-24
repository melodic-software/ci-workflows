#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

workdir="${TSC_WORKING_DIRECTORY:-.}"
project="${TSC_PROJECT:-tsconfig.json}"

run_tsc() {
  local status=0
  "$1" --noEmit -p "$project" || status=$?
  if ((status != 0)); then
    echo "::error::check-tsc: tsc failed on $project in $workdir. Its output above names each error as file(line,column): error TS<number>, or as error TS<number> alone when no source line is to blame. Fix: correct the code or its types at that place; for a module that tsc cannot find, correct the import or add the package to package.json and its lockfile. Not a fix: any, a cast, @ts-ignore, @ts-expect-error, a looser compiler option, or leaving the file out of $project." >&2
  fi
  exit "$status"
}

cd "$workdir"
if [[ ! -f "$project" ]]; then
  echo "::notice::check-tsc: $project not found in $workdir; skipping."
  exit 0
fi

if [[ ! -x node_modules/.bin/tsc && -f package-lock.json ]]; then
  npm ci --ignore-scripts --no-audit --no-fund
fi
if [[ -x node_modules/.bin/tsc ]]; then
  run_tsc node_modules/.bin/tsc
fi

if command -v tsc >/dev/null 2>&1; then
  run_tsc tsc
fi

echo "::error::check-tsc: there is no tsc in node_modules/.bin or on PATH, so $project in $workdir was not checked. Fix: add typescript to devDependencies in the package.json of $workdir and commit the package-lock.json that npm install writes. Not a fix: removing $project." >&2
exit 1
