#!/usr/bin/env bash
set -euo pipefail

export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
if [[ -n "${FETCH_TOKEN:-}" ]]; then
  login="$(printf 'x-access-token:%s' "$FETCH_TOKEN" | base64 | tr -d '\n')"
  echo "::add-mask::$login"
  unset FETCH_TOKEN
  export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_1=http.https://github.com/.extraheader
  export GIT_CONFIG_VALUE_1="AUTHORIZATION: basic $login"
fi

branch="${BASE_REF:-}"
if [[ -z "$branch" ]] || ! git ls-remote --exit-code --heads origin "refs/heads/$branch" >/dev/null; then
  branch="$(git ls-remote --symref origin HEAD | sed -n 's#^ref: refs/heads/\(.*\)[[:space:]]HEAD$#\1#p')"
fi
[[ -n "$branch" ]] || {
  echo "::warning::The base branch is not known, so checks that compare with it cannot run."
  exit 1
}
base="refs/remotes/origin/$branch"
head="$(git rev-parse HEAD)"
whole_history=2147483647
git fetch --quiet --no-tags --depth=1 origin "+refs/heads/$branch:$base"
for commits in 50 500 5000 "$whole_history"; do
  if git merge-base HEAD "$base" >/dev/null; then break; fi
  git fetch --quiet --no-tags --deepen="$commits" origin "+refs/heads/$branch:$base" "$head"
done
git merge-base HEAD "$base" >/dev/null
git symbolic-ref refs/remotes/origin/HEAD "$base"
