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
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
export function run(root, [command, ref]) {
  if (command === "changes") {
    process.stdout.write(`changes to ${ref}\n`);
    const { stdout: proposed } = spawnSync("git", ["-C", root, "show", `${ref}:./shared-files.json`], { encoding: "utf8" });
    const { homes: after = [] } = JSON.parse(proposed);
    const { homes: before = [] } = JSON.parse(fs.readFileSync(path.join(root, "shared-files.json"), "utf8"));
    for (const [index, { to, commit }] of before.entries()) {
      if (commit !== after[index].commit) process.stdout.write(`${to}: ${commit} -> ${after[index].commit}\n`);
    }
  } else {
    fs.appendFileSync(process.env.FETCHED, `${command} ${path.resolve(root)}\n`);
  }
  const { GH_TOKEN, GITHUB_TOKEN, GH_CONFIG_DIR, HOME } = process.env;
  const { stdout: helpers } = spawnSync("git", ["config", "--get-all", "credential.helper"], { encoding: "utf8" });
  const logins = [path.join(GH_CONFIG_DIR, "hosts.yml"), path.join(HOME, ".netrc")];
  if (GH_TOKEN || GITHUB_TOKEN || helpers || logins.some((file) => fs.existsSync(file))) {
    process.stderr.write("the tool has a login\n");
    return 1;
  }
  if (spawnSync("git", ["-C", root, "status"]).status !== 0) {
    process.stderr.write("the tool cannot use the checkout\n");
    return 1;
  }
  if (spawnSync("git", ["ls-remote", pathToFileURL(process.env.LOCAL_REPOSITORY).href]).status === 0) {
    process.stderr.write("the tool can read a local repository\n");
    return 1;
  }
  return fs.readFileSync(path.join(root, "shared-files.json"), "utf8").includes(command) ? 1 : 0;
}
TOOL

export LOCAL_REPOSITORY="$temporary_directory/local"
git init -q "$LOCAL_REPOSITORY"
export GH_TOKEN=login GITHUB_TOKEN=login GH_CONFIG_DIR="$temporary_directory/login"
mkdir -- "$GH_CONFIG_DIR"
printf 'github.com:\n' >"$GH_CONFIG_DIR/hosts.yml"
export HOME="$GH_CONFIG_DIR"
printf 'machine github.com login test\n' >"$HOME/.netrc"
printf '[credential]\n\thelper = global\n[safe]\n\tdirectory = *\n' >"$temporary_directory/global-settings"
printf '[credential]\n\thelper = system\n' >"$temporary_directory/system-settings"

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
add_list app '{"stub": "check-commits"}'
run fetch
[[ $rc -eq 1 && $output == *'::error file=app/shared-files.json::'*'not on the default branch'*'re-run the failed job'* ]] || fail "an unmerged commit: exit $rc ($output)"
[[ $(<"$FETCHED") == "check-commits $repository/app" ]] || fail 'files of an unmerged commit were fetched'

new_repository
add_list app '{"stub": "fetch"}'
run fetch
[[ $rc -eq 1 ]] || fail "a failed fetch: exit $rc"
[[ $output == *'::error file=app/shared-files.json::'* ]] || fail "a failed fetch names no list: $output"

new_repository
add_list $'odd\n::error::forged' '{"stub": "fetch"}'
run fetch
[[ $rc -eq 1 && $output == *'::error file=odd%0A%3A%3Aerror%3A%3Aforged/shared-files.json::'* ]] || fail "an odd folder name: exit $rc ($output)"
[[ $output != *$'\n::error::forged'* ]] || fail 'a folder name became a workflow command'

for folder in .git/hooks nested/.GIT 'git~1/hooks'; do
  new_repository
  add_list . "{\"homes\": [{\"to\": \".shared-files/a\"}, {\"to\": \"$folder\"}]}"
  run fetch
  [[ $rc -eq 1 && $output == *'names a folder of Git as a target'* && ! -s $FETCHED ]] || fail "target $folder: exit $rc ($output)"
done

new_repository
add_list -h '{"homes": [{"to": ".git/hooks"}]}'
run fetch
[[ $rc -eq 1 && $output == *'names a folder of Git as a target'* && ! -s $FETCHED ]] || fail "a list whose path starts like an option: exit $rc ($output)"

new_repository
add_list $'app\n' '{}'
run fetch
[[ $rc -eq 0 && $(<"$FETCHED") == "check-commits $repository/app"$'\n\n'"fetch $repository/app" ]] || fail "a folder name that ends in a line break: exit $rc ($output)"

new_repository
add_list . '{}'
GIT_CONFIG_GLOBAL="$temporary_directory/global-settings" GIT_CONFIG_SYSTEM="$temporary_directory/system-settings" \
  GIT_CONFIG_NOSYSTEM=0 GIT_TEST_ASSUME_DIFFERENT_OWNER=1 run fetch
[[ $rc -eq 0 ]] || fail "a runner with logins in its Git settings and a checkout of another owner: exit $rc ($output)"

new_repository
add_list . '{"homes": [{"to": ".shared-files/a.git"}]}'
run fetch
[[ $rc -eq 0 ]] || fail "a target that only ends in .git: exit $rc ($output)"

new_repository
mkdir -p -- "$repository/app/.shared-files/.tool"
ln -s "$temporary_directory" "$repository/app/.shared-files/.tool/unfinished"
add_list app '{}'
run fetch
[[ $rc -eq 1 && $output == *'Git tracks app/.shared-files/.tool/unfinished'* && ! -s $FETCHED ]] || fail "a tracked link in the work folder: exit $rc ($output)"

commit() {
  git -C "$repository" -c user.name=test -c user.email=test@example.com commit -qm change
  git -C "$repository" rev-parse HEAD
}
context="$temporary_directory/context"
mkdir -- "$context"
export TARGET_DIRS="$context"$'\n'"$temporary_directory/absent"
new_repository
add_list . '{}'
add_list same '{}'
MERGE_BASE="$(commit)"
add_list . '{"homes": []}'
add_list new '{}'
COMPARE_TO="$(commit)"
export MERGE_BASE COMPARE_TO
git -C "$repository" checkout -q "$MERGE_BASE"
run changes
[[ $rc -eq 0 && $(<"$context/shared-files-changes.diff") == $'# shared-files.json\nchanges to '"$COMPARE_TO" ]] ||
  fail "changes: exit $rc ($output) $(cat -- "$context"/*)"
rm -- "$context/shared-files-changes.diff"
timeout_folder="$temporary_directory/timeout"
mkdir -- "$timeout_folder"
cat >"$timeout_folder/timeout" <<'TIMEOUT'
#!/usr/bin/env bash
echo "::error::the time limit is $1" >&2
exit 124
TIMEOUT
chmod +x "$timeout_folder/timeout"
PATH="$timeout_folder:$PATH" run changes
[[ $rc -eq 1 && $output == *'the time limit is 3m'* && ! -e "$context/shared-files-changes.diff" ]] ||
  fail "the comparison of the shared files has no time limit: exit $rc ($output)"
COMPARE_TO="$MERGE_BASE" run changes
[[ $rc -eq 0 && ! -e "$context/shared-files-changes.diff" ]] || fail "no changed list: exit $rc ($output)"

add_sources() {
  add_list app "{\"homes\": [{\"to\": \"first\", \"commit\": \"$1\"}, {\"to\": \"second\", \"commit\": \"$2\"}]}"
}
new_repository
add_sources old old
MERGE_BASE="$(commit)"
add_sources old 'new in the pull request'
COMPARE_TO="$(commit)"
git -C "$repository" checkout -q "$MERGE_BASE"
add_sources 'new on main' old
commit >/dev/null
run changes
[[ $rc -eq 0 && $(<"$context/shared-files-changes.diff") == $'# app/shared-files.json\nchanges to '"$COMPARE_TO"$'\nsecond: old -> new in the pull request' ]] ||
  fail "main and the pull request moved different sources: exit $rc ($output) $(cat -- "$context"/*)"

rm -- "$context/shared-files-changes.diff"
for folder in .git/hooks nested/.GIT 'git~1/hooks'; do
  new_repository
  add_list app "{\"homes\": [{\"to\": \"$folder\", \"commit\": \"old\"}]}"
  MERGE_BASE="$(commit)"
  add_list app '{"homes": [{"to": ".shared-files/a", "commit": "new"}]}'
  COMPARE_TO="$(commit)"
  run changes
  [[ $rc -eq 1 && $output == *'::error file=app/shared-files.json::'*'names a folder of Git as a target'* && ! -e "$context/shared-files-changes.diff" ]] ||
    fail "changes from target $folder: exit $rc ($output)"
  rm -f -- "$context/shared-files-changes.diff"
done

repository="$temporary_directory/no-repository"
mkdir -- "$repository"
run find
[[ $rc -ne 0 && $output == *'git could not list the tracked files'* ]] || fail "outside a repository: exit $rc ($output)"

((failures == 0)) || exit 1
echo 'download-shared-files: all tests passed'
