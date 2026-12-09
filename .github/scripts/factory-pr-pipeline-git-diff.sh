#!/usr/bin/env bash
set -euo pipefail

: "${GH_TOKEN:?}"
: "${GITHUB_SERVER_URL:?}"
: "${REPO:?}"
: "${HEAD_SHA:?}"
: "${CHECKED_OUT_SHA:=}"
: "${RAW_FILE:?}"
: "${NUMSTAT_FILE:?}"
: "${GITHUB_OUTPUT:?}"

basic="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
echo "::add-mask::$basic"
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0="http.$GITHUB_SERVER_URL/.extraheader"
export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"

base_sha="$(node -e 'const fs = require("node:fs"); const m = JSON.parse(fs.readFileSync(process.env.META_FILE, "utf8")); process.stdout.write(m.baseSha || "");')"
if [[ ! "$base_sha" =~ ^[0-9a-f]{40}$ ]]; then
  base_sha="$CHECKED_OUT_SHA"
fi

git fetch --quiet --no-tags --depth=1 --filter=blob:none origin "$HEAD_SHA"
if ! git cat-file -e "$base_sha^{commit}" 2>/dev/null; then
  git fetch --quiet --no-tags --depth=1 --filter=blob:none origin "$base_sha"
fi

merge_base="$(git merge-base "$base_sha" "$HEAD_SHA" 2>/dev/null || true)"
if [[ -z "$merge_base" ]]; then
  git fetch --quiet --no-tags --filter=blob:none origin "$base_sha" "$HEAD_SHA" || true
  merge_base="$(git merge-base "$base_sha" "$HEAD_SHA" 2>/dev/null || true)"
fi
if [[ -z "$merge_base" ]]; then
  merge_base="$(gh api "repos/$REPO/compare/$base_sha...$HEAD_SHA" --jq .merge_base_commit.sha 2>/dev/null || true)"
  if [[ "$merge_base" =~ ^[0-9a-f]{40}$ ]]; then
    git fetch --quiet --no-tags --depth=1 --filter=blob:none origin "$merge_base"
  fi
fi
if [[ ! "$merge_base" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Could not resolve merge base between $base_sha and $HEAD_SHA." >&2
  exit 1
fi

git --literal-pathspecs -c core.quotePath=false diff --raw --no-abbrev -z --find-renames --find-copies-harder "$merge_base" "$HEAD_SHA" >"$RAW_FILE"
git --literal-pathspecs -c core.quotePath=false diff --numstat -z --find-renames --find-copies-harder "$merge_base" "$HEAD_SHA" >"$NUMSTAT_FILE"
echo "merge-base=$merge_base" >>"$GITHUB_OUTPUT"
node -e '
  const fs = require("node:fs");
  fs.writeFileSync(process.env.SELECT_PAYLOAD, JSON.stringify({
    rawFile: process.env.RAW_FILE,
    numstatFile: process.env.NUMSTAT_FILE,
    pathsOutputFile: process.env.PATHS_FILE,
  }));
'
