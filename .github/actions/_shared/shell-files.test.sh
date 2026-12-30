#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
commit="$(printf '%040d' 0)"
rule="$temporary_directory/standards/$commit/components/lefthook/lib/shell-files.sh"
mkdir -p -- "${rule%/*}"
printf '%s' "$commit" >"$temporary_directory/standards/ref-main"
cat >"$rule" <<'RULE'
is_shell_file() { [[ "$1" == *planted* ]]; }
RULE

cat >"$temporary_directory/keep.sh" <<'KEEP'
set -euo pipefail
source "$1"
shift
files=("$@")
keep_shell_files files
printf '%s ' "${files[@]}"
KEEP
run_keep() {
  status=0
  kept="$(
    env STANDARDS_REF=main STANDARDS_DIR="$temporary_directory/standards" GITHUB_STEP_SUMMARY='' \
      bash "$temporary_directory/keep.sh" "$here/shell-files.sh" "$@" 2>"$temporary_directory/stderr"
  )" || status=$?
}

expect() {
  local name="$1" expected="$2" actual="$3"
  if [[ "$actual" != "$expected" ]]; then
    printf 'FAIL: %s: expected [%s], got [%s]\n%s\n' "$name" "$expected" "$actual" "$(<"$temporary_directory/stderr")" >&2
    exit 1
  fi
  printf 'PASS: %s\n' "$name"
}

run_keep script.sh a-planted-file
expect 'the rule of standards decides which files are shell files' '0 a-planted-file ' "$status $kept"

rm -- "$rule"
run_keep script.sh
expect 'a missing rule stops the check' '2 ' "$status $kept"
grep -qF 'has no components/lefthook/lib/shell-files.sh' "$temporary_directory/stderr"
printf 'PASS: the error names the missing rule file\n'
