#!/usr/bin/env bash
set -euo pipefail

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(mktemp -d)"
trap 'rm -rf -- "$repo"' EXIT

fail() {
  printf 'FAIL: %s\n%s\n' "$1" "$output" >&2
  exit 1
}

check() {
  status=0
  output="$(cd "$repo" && bash "$action_dir/check-action-metadata-filename.sh" 2>&1)" || status=$?
}

check
[[ "$status" == 1 ]] || fail 'a folder that git cannot list must fail'
[[ "$output" == *'Fix: correct the git error shown below'*'Not a fix: '* ]] || fail 'the git failure must state its fix'

git -C "$repo" init -q
mkdir -p "$repo/tools/one"
echo 'name: One' >"$repo/tools/one/action.yaml"
git -C "$repo" add -A
check
[[ "$status" == 1 ]] || fail 'action.yaml must fail'
[[ "$output" == '::error file=tools/one/action.yaml::'*'Fix: rename tools/one/action.yaml to tools/one/action.yml with git mv'*'Not a fix: '* ]] ||
  fail 'the finding must state the file, the fix and what is not a fix'

git -C "$repo" mv tools/one/action.yaml tools/one/action.yml
check
[[ "$status" == 0 ]] || fail 'the stated rename must clear the finding'

folder="$repo/tools/two"$'\n::error::spoofed'
mkdir -p "$folder"
echo 'name: Two' >"$folder/action.yaml"
git -C "$repo" add -A
check
[[ "$status" == 1 && "$output" == '::error file=tools/two%0A%3A%3Aerror%3A%3Aspoofed/action.yaml::'* && "$output" != *$'\n'* ]] ||
  fail 'a folder name with a newline must stay inside one finding'

echo 'All action filename tests passed.'
