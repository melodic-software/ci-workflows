#!/usr/bin/env bash
set -euo pipefail

target="${TARGET:?}"
dest="${TARGET_PATH:?}"
server="${GITHUB_SERVER_URL:-https://github.com}"

fail() {
  printf '::error::%s\n' "$1"
  exit 1
}

basic="$(printf 'x-access-token:%s' "${TOKEN:?}" | base64 | tr -d '\n')"
printf '::add-mask::%s\n' "$basic"
export GIT_TERMINAL_PROMPT=0
export GIT_LFS_SKIP_SMUDGE=1
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0="http.${server}/.extraheader"
export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic ${basic}"

rm -rf -- "${dest:?}"
git init -q -- "$dest" >/dev/null 2>&1 ||
  fail "Could not create the target checkout directory."
git -C "$dest" remote add origin "${server}/${target}" >/dev/null 2>&1 ||
  fail "Could not configure the target remote."

symref="$(git -C "$dest" ls-remote --symref origin HEAD 2>/dev/null)" ||
  fail "Could not read the target's default branch; git's output stays out of this public log."
branch="$(sed -n 's#^ref: refs/heads/\(.*\)\tHEAD$#\1#p' <<<"$symref")"
[[ -n "$branch" ]] || fail "The target reports no default branch."

git -C "$dest" fetch --quiet --no-tags --no-recurse-submodules --depth=1 \
  origin "+refs/heads/${branch}:refs/remotes/origin/${branch}" >/dev/null 2>&1 ||
  fail "Could not fetch the target's default branch; git's output stays out of this public log."
git -C "$dest" checkout --quiet --no-track -B "$branch" "refs/remotes/origin/${branch}" >/dev/null 2>&1 ||
  fail "Could not check out the target's default branch; git's output stays out of this public log."
echo "Checked out the target's default branch at depth 1."
