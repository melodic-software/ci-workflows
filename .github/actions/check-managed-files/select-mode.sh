#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

PR_AUTHOR="${PR_AUTHOR:-}"
PR_AUTHOR_ID="${PR_AUTHOR_ID:-}"
PR_HEAD_REF="${PR_HEAD_REF:-}"
PR_HEAD_REPO="${PR_HEAD_REPO:-}"
PR_BASE_REPO="${PR_BASE_REPO:-}"
INPUT_REPOSITORY="${INPUT_REPOSITORY:-}"
INPUT_BASE_REF="${INPUT_BASE_REF:-}"
INPUT_HEAD_REF="${INPUT_HEAD_REF:-}"
PR_BASE_SHA="${PR_BASE_SHA:-}"
PR_HEAD_SHA="${PR_HEAD_SHA:-}"
EVENT_REPOSITORY="${EVENT_REPOSITORY:-${GITHUB_REPOSITORY:-}}"

mode=hand-edit
if [[ "$PR_AUTHOR" == 'melodic-standards-sync[bot]' &&
  "$PR_HEAD_REF" == 'chore/standards-sync' &&
  -n "$PR_HEAD_REPO" && "$PR_HEAD_REPO" == "$PR_BASE_REPO" ]]; then
  mode=sync
fi
if [[ "$PR_AUTHOR" == 'dependabot[bot]' && "$PR_AUTHOR_ID" == '49699333' ]]; then
  mode=dependabot
fi
if [[ "${GITHUB_EVENT_NAME:-}" == 'merge_group' ]]; then
  mode=merge-group
fi

can_list_files=false
if [[ "${GITHUB_EVENT_NAME:-}" == 'pull_request' &&
  "$INPUT_REPOSITORY" == "$EVENT_REPOSITORY" &&
  "$INPUT_BASE_REF" == "$PR_BASE_SHA" &&
  "$INPUT_HEAD_REF" == "$PR_HEAD_SHA" ]]; then
  can_list_files=true
fi

{
  echo "mode=$mode"
  echo "can-list-files=$can_list_files"
} >>"$GITHUB_OUTPUT"
echo "managed-files-guard mode: $mode"
