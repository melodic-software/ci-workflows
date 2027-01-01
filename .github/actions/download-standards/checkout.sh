#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
here="$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=lib.sh
source "$here/lib.sh"

url="${STANDARDS_URL:-https://github.com/melodic-software/standards.git}"
root="${STANDARDS_DIR:-${RUNNER_TEMP:?RUNNER_TEMP is not set}/ci-workflows-standards}"

# resolve.sh creates this folder only when it has to fetch a branch to learn its commit.
work="$root/fetch.$$.$RANDOM$RANDOM"
sha="$(bash "$here/resolve.sh" "$work")"
dest="$root/$sha"
if [[ ! -d $dest ]]; then
  if [[ ! -d $work ]]; then
    standards_init "$work"
    standards_retry 60 "git fetch of standards $sha" git -C "$work" fetch -q --depth 1 --no-tags "$url" "$sha"
  fi
  git -C "$work" -c advice.detachedHead=false checkout -q --detach FETCH_HEAD
  [[ "$(git -C "$work" rev-parse HEAD)" == "$sha" ]] || standards_fail "the fetched commit is not $sha"
  mv -T -- "$work" "$dest" 2>/dev/null || [[ -d $dest ]] ||
    standards_fail "failed to publish standards checkout at $dest"
fi
[[ ! -d $work ]] || rm -rf -- "$work"
printf '%s\n' "$dest"
