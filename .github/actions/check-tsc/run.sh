#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

workdir="${TSC_WORKING_DIRECTORY:-.}"
project="${TSC_PROJECT:-tsconfig.json}"
config="$workdir/$project"

run_tsc() {
  local status=0 output
  output="$(mktemp)"
  "$1" --noEmit -p "$project" | tee -- "$output" || status=$?
  if ((status != 0)) && ! grep -Eq 'TS[0-9]+: ' -- "$output"; then
    echo "::error::check-tsc: tsc ended with exit status $status on $config and named no error in the code, so no code was judged. Its output above names the cause. Fix: re-run the failed job. If it fails again, correct the cause that the output names, such as a typescript version that this Node cannot run, or types so large that memory runs out. Not a fix: leaving files out of $config, or switching tsc off." >&2
    exit "$status"
  fi
  if ((status != 0)); then
    echo "::error::check-tsc: tsc failed on $config. Its output above names each error as file(line,column): error TS<number>, or as error TS<number> alone when no source line is to blame. Fix: correct the code or its types at that place; for a module that tsc cannot find, correct the import or add the package to package.json and its lockfile. Not a fix: any, a cast, @ts-ignore, @ts-expect-error, a looser compiler option, or leaving the file out of $config." >&2
  fi
  echo 'judged=true' >>"${GITHUB_OUTPUT:-/dev/null}"
  exit "$status"
}

cd "$workdir"
if [[ ! -f "$project" ]]; then
  echo "::notice::check-tsc: $config not found; skipping."
  exit 0
fi

if [[ ! -x node_modules/.bin/tsc && -f package-lock.json ]]; then
  if ! npm ci --ignore-scripts --no-audit --no-fund; then
    echo "::error::check-tsc: npm ci failed in $workdir, so tsc did not run and no code was judged. The npm error above names the cause. Fix: re-run the failed job. If it fails again, run npm install in $workdir and commit package-lock.json when that changes it, or wait until the npm registry answers. Not a fix: removing $config or package-lock.json, or switching tsc off." >&2
    exit 1
  fi
fi
if [[ -x node_modules/.bin/tsc ]]; then
  run_tsc node_modules/.bin/tsc
fi

if command -v tsc >/dev/null 2>&1; then
  run_tsc tsc
fi

echo "::error::check-tsc: there is no tsc in node_modules/.bin or on PATH, so $config was not checked. Fix: add typescript to devDependencies in $workdir/package.json and commit the package-lock.json that npm install writes. Not a fix: removing $config." >&2
exit 1
