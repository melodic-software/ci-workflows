#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "${temporary_directory:?}"' EXIT

failures=0
fail() {
  printf 'FAIL: %s\n' "$1"
  failures=$((failures + 1))
}

export STANDARDS_CHECKOUT="$temporary_directory/standards #1"
export GITHUB_OUTPUT="$temporary_directory/output"
export FETCHED="$temporary_directory/fetched"
tool_folder="$STANDARDS_CHECKOUT/components/shared-files"
mkdir -p -- "$tool_folder"
cat >"$tool_folder/fetch-shared-files.mjs" <<'TOOL'
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
export function run(root, [command]) {
  fs.appendFileSync(process.env.FETCHED, `${command} ${path.resolve(root)}\n`);
  return fs.readFileSync(path.join(root, "shared-files.json"), "utf8").includes(command) ? 1 : 0;
}
TOOL

new_repository() {
  repository="$(mktemp -d "$temporary_directory/repository.XXXXXX")"
  git -c init.defaultBranch=main init -q "$repository"
}

add_list() {
  mkdir -p -- "$repository/$1"
  printf '%s\n' "$2" >"$repository/$1/shared-files.json"
  printf 'throw new Error("code of the checked repository ran");\n' >"$repository/$1/shared-files.mjs"
  git -C "$repository" add -A
}

run() {
  rc=0
  : >"$GITHUB_OUTPUT"
  : >"$FETCHED"
  output="$(cd "$repository" && bash "$action_directory/run.sh" "$1" 2>&1)" || rc=$?
}

new_repository
printf '{}\n' >"$repository/shared-files.json"
run find
[[ $(<"$GITHUB_OUTPUT") == 'found=false' ]] || fail 'an untracked list counts as a list'

add_list . '{}'
add_list 'apps/one app' '{}'
run find
[[ $(<"$GITHUB_OUTPUT") == 'found=true' ]] || fail 'a tracked list is not found'
run fetch
[[ $rc -eq 0 ]] || fail "fetch: exit $rc ($output)"
expected="$(for folder in "$repository" "$repository/apps/one app"; do
  printf '%s\n' "check-commits $folder" "fetch $folder"
done)"
[[ $(sort -t / -k 2 -s "$FETCHED") == "$expected" ]] || fail "fetch: ran for '$(<"$FETCHED")'"

new_repository
add_list app check-commits
run fetch
[[ $rc -eq 1 && $output == *'::error file=app/shared-files.json::'*'not on the default branch'*'re-run the failed job'* ]] || fail "an unmerged commit: exit $rc ($output)"
[[ $(<"$FETCHED") == "check-commits $repository/app" ]] || fail 'files of an unmerged commit were fetched'

new_repository
add_list app fetch
run fetch
[[ $rc -eq 1 ]] || fail "a failed fetch: exit $rc"
[[ $output == *'::error file=app/shared-files.json::'* ]] || fail "a failed fetch names no list: $output"

new_repository
add_list $'odd\n::error::forged' fetch
run fetch
[[ $rc -eq 1 && $output == *'::error file=odd%0A%3A%3Aerror%3A%3Aforged/shared-files.json::'* ]] || fail "an odd folder name: exit $rc ($output)"
[[ $output != *$'\n::error::forged'* ]] || fail 'a folder name became a workflow command'

repository="$temporary_directory/no-repository"
mkdir -- "$repository"
run find
[[ $rc -ne 0 && $output == *'git could not list the tracked files'* ]] || fail "outside a repository: exit $rc ($output)"

((failures == 0)) || exit 1
echo 'download-shared-files: all tests passed'
