#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${REPOSITORY:?REPOSITORY is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
BASE_SHA="${BASE_SHA:-}"

file=""
local_overlay=""
copy="$RUNNER_TEMP/zizmor-base-config.yml"
local_copy="$RUNNER_TEMP/zizmor-base-local-overlay.yml"
local_overlay_state="$RUNNER_TEMP/zizmor-local-overlay.path"
errors="$RUNNER_TEMP/zizmor-base-config.err"
rm -f -- "$local_copy" "$local_overlay_state"

local_base=""
if [[ -n "$BASE_SHA" && "$(git rev-parse -q --verify 'HEAD^1^{commit}' || true)" == "$BASE_SHA" ]]; then
  local_base=1
fi

FOUND_PATH=""
read_candidate() {
  local candidate="$1" dest="$2" label="$3" entry=""
  FOUND_PATH=""
  if [[ -n "$local_base" ]]; then
    entry="$(git ls-tree "$BASE_SHA" -- "$candidate")"
    if [[ -z "$entry" ]]; then
      return 0
    fi
    if [[ "$entry" != 120000\ * ]]; then
      git show "$BASE_SHA:$candidate" >"$dest"
      FOUND_PATH="$dest"
      echo "$label: $candidate at the base commit $BASE_SHA (the caller's own)"
      return 0
    fi
  fi
  if [[ -n "$entry" || (-z "$local_base" && -n "$BASE_SHA") ]]; then
    if gh api -H 'Accept: application/vnd.github.raw' \
      "repos/$REPOSITORY/contents/$candidate?ref=$BASE_SHA" >"$dest" 2>"$errors"; then
      FOUND_PATH="$dest"
      echo "$label: $candidate at the base commit $BASE_SHA (the caller's own)"
      return 0
    fi
    if grep -q 'HTTP 404' -- "$errors"; then
      return 0
    fi
    cat -- "$errors" >&2
    if grep -qiE 'rate limit|HTTP (429|5[0-9][0-9])' -- "$errors"; then
      echo "::error::GitHub refused the read of $candidate at the base commit $BASE_SHA (a rate limit or server error); re-run once it clears."
    else
      echo "::error::$candidate could not be read at the base commit $BASE_SHA."
    fi
    exit 2
  elif [[ -f "$candidate" ]]; then
    FOUND_PATH="$candidate"
    echo "$label: $candidate (the caller's own)"
  fi
}

for candidate in .github/zizmor.yaml .github/zizmor.yml zizmor.yaml zizmor.yml; do
  read_candidate "$candidate" "$copy" "zizmor config"
  if [[ -n "$FOUND_PATH" ]]; then
    file="$FOUND_PATH"
    break
  fi
done

if [[ -n "$file" ]] && grep -Eq '^  (unpinned-uses|dependabot-cooldown):' "$file"; then
  read_candidate ".github/zizmor-local.yaml" "$local_copy" "zizmor local overlay"
  local_overlay="$FOUND_PATH"
  printf '%s\n' "$local_overlay" >"$local_overlay_state"
fi

{
  echo "file=$file"
  echo "local-overlay=$local_overlay"
} >>"$GITHUB_OUTPUT"
