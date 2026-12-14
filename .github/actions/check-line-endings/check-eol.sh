#!/usr/bin/env bash
set -euo pipefail

read -r -d '' -a paths <<<"${PATHS:-.}" || true

scratch_directory="$(mktemp -d)"
trap 'rm -rf -- "$scratch_directory"' EXIT
export GIT_INDEX_FILE="$scratch_directory/index"
git read-tree HEAD
git add --renormalize -- "${paths[@]}"
mapfile -d '' -t drifted < <(git diff-index --cached --name-only -z HEAD --)

if [[ "${#drifted[@]}" -eq 0 ]]; then
  echo "Index EOL clean — no stale blobs."
  exit 0
fi

echo "::error::Index-level EOL drift. Fix locally: 'git add --renormalize . && git commit'. Drifted files:"
printf '%s\n' "${drifted[@]}"
exit 1
