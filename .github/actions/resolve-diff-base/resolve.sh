#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../_shared/merge-queue-base.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/merge-queue-base.sh"

event="${EVENT_NAME:-${GITHUB_EVENT_NAME:-}}"
output="${GITHUB_OUTPUT:-/dev/null}"
remote="${REMOTE:-origin}"

emit() {
  local ref="$1" mode="$2"
  {
    printf 'ref=%s\n' "$ref"
    printf 'mode=%s\n' "$mode"
  } >>"$output"
}

whole() {
  echo "::notice::$1; this ${event:-unknown} run tests the whole tree."
  emit "" "whole-tree"
  exit 0
}

if [[ ! "$remote" =~ ^[A-Za-z0-9._-]+$ || "$remote" == -* ]]; then
  echo "::error::resolve-diff-base: invalid remote name '${remote}'; refusing fail-closed." >&2
  exit 1
fi

case "$event" in
  pull_request | pull_request_target)
    base_ref="${BASE_REF:-}"
    base_ref="${base_ref#refs/heads/}"
    if [[ -z "$base_ref" || "$base_ref" == -* ]]; then
      echo "::error::resolve-diff-base: invalid base-ref '${base_ref}'; refusing fail-closed." >&2
      exit 1
    fi
    if ! git check-ref-format --branch "$base_ref" >/dev/null 2>&1; then
      echo "::error::resolve-diff-base: base-ref '${base_ref}' failed git check-ref-format --branch; refusing fail-closed." >&2
      exit 1
    fi
    emit "${remote}/${base_ref}" "pull-request"
    ;;
  merge_group)
    base_sha="$(print_unmerged_queue_base "${BASE_REF:-}" "${MERGE_GROUP_BASE_SHA:-}" "$remote")"
    if [[ -z "$base_sha" ]]; then
      whole "This clone does not show which commits of the merge group are not on ${BASE_REF:-the target branch} yet"
    fi
    echo "::notice::Diff base: ${base_sha:0:9}, the last commit before the unmerged merge group."
    emit "$base_sha" "merge-group"
    ;;
  *)
    whole "A ${event:-unknown} run has no diff base"
    ;;
esac
