#!/usr/bin/env bash
set -euo pipefail

: "${GH_TOKEN:?}"
: "${GITHUB_SERVER_URL:?}"
: "${REPO:=${GITHUB_REPOSITORY:?}}"
: "${HEAD_SHA:?}"
: "${CHECKED_OUT_SHA:=}"
: "${META_FILE:=${RUNNER_TEMP:-}/pr-meta.json}"
: "${RAW_FILE:=${RUNNER_TEMP:-}/pr-raw.tsv}"
: "${NUMSTAT_FILE:=${RUNNER_TEMP:-}/pr-numstat.tsv}"
: "${PATCH_FILE:=${RUNNER_TEMP:-}/pr-full.patch}"
: "${SELECT_PAYLOAD:=${RUNNER_TEMP:-}/select-paths-payload.json}"
: "${PATHS_FILE:=${RUNNER_TEMP:-}/paths-to-fetch.nul}"
: "${RENAMES_FILE:=${RUNNER_TEMP:-}/edited-renames.nul}"
: "${GITHUB_OUTPUT:?}"
export META_FILE RAW_FILE NUMSTAT_FILE PATCH_FILE SELECT_PAYLOAD PATHS_FILE RENAMES_FILE

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
basic="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
echo "::add-mask::$basic"
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0="http.$GITHUB_SERVER_URL/.extraheader"
export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"

base_sha="$(node "$script_dir/stage-workflow-payload.mjs" diff-meta-base-sha)"
if [[ ! "$base_sha" =~ ^[0-9a-f]{40}$ ]]; then
  base_sha="$CHECKED_OUT_SHA"
fi

ask_merge_base() {
  gh api "repos/$REPO/compare/$base_sha...$HEAD_SHA" --jq .merge_base_commit.sha 2>/dev/null || true
}
fetch_commits() {
  git fetch --quiet --no-tags --depth=1 --filter=blob:none origin "$@"
}

fetch_refs=("$HEAD_SHA")
default_branch_prefetched="false"
if [[ -n "${DEFAULT_BRANCH:-}" && "$DEFAULT_BRANCH" != -* ]] && git check-ref-format "refs/heads/$DEFAULT_BRANCH" >/dev/null 2>&1; then
  fetch_refs+=("+refs/heads/$DEFAULT_BRANCH:refs/remotes/origin/$DEFAULT_BRANCH")
  default_branch_prefetched="true"
fi

# A shallow clone cannot find the merge base itself, so GitHub names it first and one fetch gets both commits.
# The base commit stays apart: git gets it with its history, which the trust check of earlier reviews walks.
asked="false"
answer=""
if [[ "$(git rev-parse --is-shallow-repository)" == "true" ]]; then
  asked="true"
  answer="$(ask_merge_base)"
fi
joined="false"
if [[ "$answer" =~ ^[0-9a-f]{40}$ ]] && fetch_commits "${fetch_refs[@]}" "$answer"; then
  joined="true"
elif ! fetch_commits "${fetch_refs[@]}"; then
  default_branch_prefetched="false"
  fetch_commits "$HEAD_SHA"
fi
if ! git cat-file -e "$base_sha^{commit}" 2>/dev/null; then
  fetch_commits "$base_sha"
fi

merge_base="$(git merge-base "$base_sha" "$HEAD_SHA" 2>/dev/null || true)"
if [[ -z "$merge_base" ]]; then
  git fetch --quiet --no-tags --filter=blob:none origin "$base_sha" "$HEAD_SHA" || true
  merge_base="$(git merge-base "$base_sha" "$HEAD_SHA" 2>/dev/null || true)"
fi
if [[ -z "$merge_base" ]]; then
  [[ "$asked" == "true" ]] || answer="$(ask_merge_base)"
  merge_base="$answer"
  if [[ "$merge_base" =~ ^[0-9a-f]{40}$ && "$joined" == "false" ]]; then
    fetch_commits "$merge_base"
  fi
fi
if [[ ! "$merge_base" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Could not resolve merge base between $base_sha and $HEAD_SHA." >&2
  exit 1
fi

combined_file="$(mktemp)"
trap 'rm -f "$combined_file"' EXIT
git --literal-pathspecs -c core.quotePath=false diff --raw --numstat --no-abbrev -z --find-renames --find-copies-harder --ignore-submodules=none "$merge_base" "$HEAD_SHA" >"$combined_file"
echo "merge-base=$merge_base" >>"$GITHUB_OUTPUT"
echo "default-branch-prefetched=$default_branch_prefetched" >>"$GITHUB_OUTPUT"
COMBINED_DIFF_FILE="$combined_file" node "$script_dir/stage-workflow-payload.mjs" diff-select-paths
