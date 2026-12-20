#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

standards_dir="$temporary_directory/standards"
mkdir -p -- "$standards_dir/components/max-file-lines"
capture_file="$temporary_directory/captured-args"
cat >"$standards_dir/components/max-file-lines/check-max-file-lines.mjs" <<'JS'
import fs from "node:fs";
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify(process.argv.slice(2)));
JS

failures=0
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  failures=$((failures + 1))
}

init_repo() {
  local dir="$1"
  mkdir -p -- "$dir"
  git -C "$dir" -c init.defaultBranch=main init -q
  git -C "$dir" config user.name "CI Test"
  git -C "$dir" config user.email "ci-test@example.invalid"
}

run_check() {
  local repo="$1" mode="$2" base_ref="$3"
  rm -f -- "$capture_file"
  (
    cd "$repo"
    STANDARDS_DIR="$standards_dir" MODE="$mode" BASE_REF="$base_ref" CAPTURE_FILE="$capture_file" \
      bash "$action_dir/run.sh" check
  )
}

echo 'case: PR deleting .github/max-file-lines.json cannot downgrade auto mode to advisory'
repo_del="$temporary_directory/repo-del"
init_repo "$repo_del"
mkdir -p -- "$repo_del/.github"
printf '{"files":{}}\n' >"$repo_del/.github/max-file-lines.json"
git -C "$repo_del" add -A
git -C "$repo_del" commit -qm 'base with config'
base_sha="$(git -C "$repo_del" rev-parse HEAD)"
git -C "$repo_del" update-ref refs/remotes/origin/main "$base_sha"
git -C "$repo_del" checkout -q -b pr-branch
rm -- "$repo_del/.github/max-file-lines.json"
git -C "$repo_del" add -A
git -C "$repo_del" commit -qm 'pr deletes config'

run_check "$repo_del" auto main
captured="$(<"$capture_file")"
if [[ "$captured" != *'"--mode","enforcing"'* ]]; then
  fail "expected --mode enforcing when origin/main has config, got: $captured"
fi

echo 'case: repo without config on base or head stays advisory in auto mode'
repo_none="$temporary_directory/repo-none"
init_repo "$repo_none"
printf 'hello\n' >"$repo_none/README.md"
git -C "$repo_none" add -A
git -C "$repo_none" commit -qm 'base without config'
git -C "$repo_none" update-ref refs/remotes/origin/main "$(git -C "$repo_none" rev-parse HEAD)"

run_check "$repo_none" auto main
captured="$(<"$capture_file")"
if [[ "$captured" != *'"--mode","advisory"'* ]]; then
  fail "expected --mode advisory when neither base nor head has config, got: $captured"
fi

echo 'case: PR adding .github/max-file-lines.json enforces in auto mode'
mkdir -p -- "$repo_none/.github"
printf '{"files":{}}\n' >"$repo_none/.github/max-file-lines.json"
run_check "$repo_none" auto main
captured="$(<"$capture_file")"
if [[ "$captured" != *'"--mode","enforcing"'* ]]; then
  fail "expected --mode enforcing when PR adds config, got: $captured"
fi

if [[ "$failures" -ne 0 ]]; then
  printf '%s check-max-file-lines test(s) failed\n' "$failures" >&2
  exit 1
fi
echo 'All check-max-file-lines run.sh tests passed.'
