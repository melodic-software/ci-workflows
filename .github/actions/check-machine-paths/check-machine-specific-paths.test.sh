#!/usr/bin/env bash
set -euo pipefail

if [[ -z ${REAL_STANDARDS_ROOT:-} ]]; then
  echo "REAL_STANDARDS_ROOT unset: skipped the home folder cases."
  exit 0
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
export STANDARDS_DIR="$REAL_STANDARDS_ROOT"

SLASH=/
BACKSLASH=$'\\\\'
HOME_FOLDER="${SLASH}home${SLASH}jdoe"
failures=0

new_repo() {
  repo="$(mktemp -d "$temporary_directory/case.XXXXXX")"
  git -C "$repo" init -q
}

add_file() {
  mkdir -p -- "$(dirname -- "$repo/$1")"
  printf '%b' "$2" >"$repo/$1"
  git -C "$repo" add -A
}

scan() {
  status=0
  : >"$temporary_directory/step-output"
  output="$(cd -- "$repo" && GIT_CEILING_DIRECTORIES="$temporary_directory" GITHUB_OUTPUT="$temporary_directory/step-output" \
    EXCLUDE="${1:-}" bash "$here/check-machine-specific-paths.sh" 2>&1)" || status=$?
  judged="$(<"$temporary_directory/step-output")"
}

expect() {
  if [[ "$status" == "$2" && "$output" == *"$3"* && "$judged" == "${4-judged=true}" ]]; then
    printf 'PASS: %s\n' "$1"
    return
  fi
  printf 'FAIL: %s (status %s, output "%s")\n%s\n' "$1" "$status" "$judged" "$output" >&2
  failures=$((failures + 1))
}

for name in notes.md page.mjs main.go page.css page.html icon.svg settings.ini Makefile 'a b/ü.txt' evals/case.sh .chezmoi.toml.tmpl; do
  new_repo
  add_file "$name" "first\nsee $HOME_FOLDER${SLASH}src\n"
  scan
  expect "a home folder in $name is found" 1 "- $name:2"
done

for folder in "${SLASH}Users${SLASH}jdoe" "C:${BACKSLASH}Users${BACKSLASH}jdoe" "${SLASH}mnt${SLASH}c${SLASH}Users${SLASH}jdoe"; do
  new_repo
  add_file notes.md "see $folder\n"
  scan
  expect "$folder is found" 1 '- notes.md:1'
done

new_repo
add_file page.mjs "${SLASH}home${SLASH}<user>${SLASH}a ${SLASH}home${SLASH}runner${SLASH}work ${SLASH}Users${SLASH}Shared \$HOME${SLASH}src docs${SLASH}a\n"
scan
expect 'a placeholder, a variable, an account of no person and a relative path pass' 0 'No home folder of one person found.'

new_repo
add_file kept/a.md "$HOME_FOLDER\n"
scan ':(exclude)kept/**'
expect 'an excluded file passes' 0 'No home folder of one person found.'
add_file b.md "$HOME_FOLDER\n"
scan ':(exclude)kept/**'
expect 'a file beside an excluded one is found' 1 '- b.md:1'

new_repo
printf '%s\n' "$HOME_FOLDER" >"$repo/untracked.md"
scan
expect 'an untracked file is not read' 0 'No home folder of one person found.'

new_repo
add_file '::error::spoof/a.md' "$HOME_FOLDER\n"
scan
expect 'a file name cannot start a workflow command' 1 '- ::error::spoof/a.md:1'

new_repo
add_file a:b.md "$HOME_FOLDER\ntext\n$HOME_FOLDER\n"
add_file a:c.md "$HOME_FOLDER\n"
scan
expect 'every line in files with a colon in the name is listed' 1 $'- a:b.md:1\n- a:b.md:3\n- a:c.md:1\n'

new_repo
add_file notes.md "$(for ((line = 1; line <= 21; line++)); do printf '%s\\n' "$HOME_FOLDER"; done)"
scan
expect 'a long list is cut and says so' 1 'notes.md:20
showing 20 of 21'

new_repo
add_file notes.md 'text\n'
STANDARDS_DIR="$temporary_directory/none" scan
expect 'a missing rule file fails and says that no code was judged' 1 'no code was judged' ''

repo="$(mktemp -d "$temporary_directory/case.XXXXXX")"
scan
expect 'a folder that Git cannot read fails and is not judged' 1 'no code was judged' ''

new_repo
add_file notes.md "$HOME_FOLDER\n"
mkdir "$repo/rules"
ln -s "$REAL_STANDARDS_ROOT/components" "$repo/rules/components"
STANDARDS_DIR=rules scan
expect 'a relative path to standards is found' 1 '- notes.md:1'

new_repo
add_file notes.md "text\n"
printf '%s\n' "$HOME_FOLDER" >"$repo/notes.md"
scan
expect 'a change that is not staged is read' 1 '- notes.md:1'
rm -- "$repo/notes.md"
scan
expect 'a deleted file is left out' 0 'No home folder of one person found.'

new_repo
add_file notes.md "$HOME_FOLDER\n"
add_file .gitleaksignore 'notes.md:path-home-folder:1\nrepository/notes.md:path-home-folder:1\n./notes.md:path-home-folder:1\n'
scan
expect 'a .gitleaksignore of the repository hides nothing' 1 '- notes.md:1'

new_repo
add_file .gitattributes '*.bin filter=probe\n'
add_file data.bin 'text\n'
git -C "$repo" config filter.probe.smudge "touch '$temporary_directory/filter-ran'; cat"
scan
expect 'a repository with a Git filter passes' 0 'No home folder of one person found.'
if [[ -e "$temporary_directory/filter-ran" ]]; then
  echo 'FAIL: the check ran a Git filter, which can download files' >&2
  failures=$((failures + 1))
fi

new_repo
add_file ./--checkpoint=1 "$HOME_FOLDER\n"
scan
expect 'a file name that looks like an option is read' 1 '- --checkpoint=1:1'

if ((failures > 0)); then
  printf '%d case(s) failed.\n' "$failures" >&2
  exit 1
fi
