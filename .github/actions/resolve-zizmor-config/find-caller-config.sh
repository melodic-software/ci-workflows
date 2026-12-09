#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${REPOSITORY:?REPOSITORY is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
BASE_SHA="${BASE_SHA:-}"

file=
copy="$RUNNER_TEMP/zizmor-base-config.yml"
errors="$RUNNER_TEMP/zizmor-base-config.err"
local_base=
if [[ -n "$BASE_SHA" && "$(git rev-parse -q --verify 'HEAD^1^{commit}' || true)" == "$BASE_SHA" ]]; then
  local_base=1
fi
for candidate in .github/zizmor.yml .github/zizmor.yaml zizmor.yml zizmor.yaml; do
  entry=
  if [[ -n "$local_base" ]]; then
    entry=$(git ls-tree "$BASE_SHA" -- "$candidate")
    [[ -n "$entry" ]] || continue
    if [[ "$entry" != 120000\ * ]]; then
      git show "$BASE_SHA:$candidate" >"$copy"
      file=$copy
      echo "zizmor config: $candidate at the base commit $BASE_SHA (the caller's own)"
      break
    fi
  fi
  if [[ -n "$entry" || (-z "$local_base" && -n "$BASE_SHA") ]]; then
    if gh api -H 'Accept: application/vnd.github.raw' \
      "repos/$REPOSITORY/contents/$candidate?ref=$BASE_SHA" >"$copy" 2>"$errors"; then
      file=$copy
      echo "zizmor config: $candidate at the base commit $BASE_SHA (the caller's own)"
      break
    fi
    if ! grep -q 'HTTP 404' -- "$errors"; then
      cat -- "$errors" >&2
      if grep -qiE 'rate limit|HTTP (429|5[0-9][0-9])' -- "$errors"; then
        echo "::error::GitHub refused the read of $candidate at the base commit $BASE_SHA (a rate limit or server error); re-run once it clears."
      else
        echo "::error::$candidate could not be read at the base commit $BASE_SHA."
      fi
      exit 2
    fi
  elif [[ -f "$candidate" ]]; then
    file=$candidate
    echo "zizmor config: $candidate (the caller's own)"
    break
  fi
done
echo "file=$file" >>"$GITHUB_OUTPUT"
