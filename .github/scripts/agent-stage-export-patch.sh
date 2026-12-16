#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT?}" "${RUNNER_TEMP?}" "${STAGE?}" "${LEG_ID?}" "${RUN_ATTEMPT?}"
rm -rf .automation-context
tmp_index="$RUNNER_TEMP/automation-index-${STAGE}-${LEG_ID}-${RUN_ATTEMPT}"
cp .git/index "$tmp_index"
GIT_INDEX_FILE="$tmp_index" git add -A
patch_name="automation-patch-${STAGE}-${LEG_ID}-${RUN_ATTEMPT}.patch"
patch_path="$RUNNER_TEMP/$patch_name"
GIT_INDEX_FILE="$tmp_index" git diff --cached --binary "${BASE_SHA:-HEAD}" >"$patch_path"
rm -f "$tmp_index"
if [[ -s "$patch_path" ]]; then
  printf 'artifact-name=%s\nartifact-path=%s\n' "$patch_name" "$patch_path" >>"$GITHUB_OUTPUT"
fi
