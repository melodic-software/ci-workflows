#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(mktemp -d)"
trap 'rm -rf -- "$repo"' EXIT

git -C "$repo" init -q
printf '\xef\xbb\xbf# Real Heading\n' >"$repo/cited.md"
# shellcheck disable=SC2016 # The backticks are Markdown.
printf 'See `cited.md` "Real Heading".\n' >"$repo/source.md"
git -C "$repo" add -A

for locale in C C.UTF-8; do
  LC_ALL="$locale" bash "$action_dir/check-heading-cites.sh" --root "$repo" || {
    printf 'FAIL: a heading after a byte order mark was not indexed under %s\n' "$locale" >&2
    exit 1
  }
done
echo 'check-heading-cites.test.sh: passed'
