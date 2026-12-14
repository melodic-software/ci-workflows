#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

failures=0
run_case() {
  local name="$1" expected="$2" repo="$3"
  local output status
  set +e
  output="$(
    cd "$repo"
    env PATHS="${PATHS:-.}" bash "$action_dir/check-eol.sh" 2>&1
  )"
  status=$?
  set -e
  CASE_OUTPUT="$output"
  if [[ "$status" != "$expected" ]]; then
    printf 'FAIL: %s: expected status %s, got %s\n%s\n' "$name" "$expected" "$status" "$output" >&2
    failures=$((failures + 1))
    return 0
  fi
  printf 'PASS: %s (status %s)\n' "$name" "$expected"
}

expect_contains() {
  local name="$1" needle="$2"
  if [[ "$CASE_OUTPUT" != *"$needle"* ]]; then
    printf 'FAIL: %s: output did not contain %q\n%s\n' "$name" "$needle" "$CASE_OUTPUT" >&2
    failures=$((failures + 1))
    return 0
  fi
  printf 'PASS: %s\n' "$name"
}

expect_not_contains() {
  local name="$1" needle="$2"
  if [[ "$CASE_OUTPUT" == *"$needle"* ]]; then
    printf 'FAIL: %s: output unexpectedly contained %q\n%s\n' "$name" "$needle" "$CASE_OUTPUT" >&2
    failures=$((failures + 1))
    return 0
  fi
  printf 'PASS: %s\n' "$name"
}

init_repo() {
  local repo="$1"
  mkdir -p -- "$repo"
  git -C "$repo" init -q
  git -C "$repo" config core.autocrlf false
  git -C "$repo" checkout -q -b main
  printf '*.cmd text eol=crlf\n*.sh text eol=lf\n*.txt text\n*.bin -text\n' >"$repo/.gitattributes"
}

commit_all() {
  local repo="$1"
  git -C "$repo" add -A
  git -C "$repo" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm 'test'
}

stage_stale_crlf_blob() {
  local repo="$1" path="$2" blob
  mkdir -p -- "$(dirname -- "$repo/$path")"
  printf 'line one\r\nline two\r\n' >"$repo/$path"
  blob="$(git -C "$repo" hash-object -w --no-filters -- "$path")"
  git -C "$repo" update-index --add --cacheinfo "100644,$blob,$path"
}

clean="$temporary_directory/clean"
init_repo "$clean"
printf '@echo off\r\necho ok\r\n' >"$clean/run.cmd"
printf 'echo ok\n' >"$clean/run.sh"
printf 'notes\n' >"$clean/notes.txt"
commit_all "$clean"
run_case 'eol=crlf file stored LF in the index is clean' 0 "$clean"
expect_contains 'clean tree prints success' 'Index EOL clean'
expect_not_contains 'clean tree does not report run.cmd' 'run.cmd'

crlf_drift="$temporary_directory/crlf-drift"
init_repo "$crlf_drift"
printf 'echo ok\n' >"$crlf_drift/run.sh"
commit_all "$crlf_drift"
stage_stale_crlf_blob "$crlf_drift" 'stale.cmd'
git -C "$crlf_drift" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm 'stale'
run_case 'eol=crlf file committed with a CRLF blob fails' 1 "$crlf_drift"
expect_contains 'crlf drift reports stale.cmd' 'stale.cmd'
expect_not_contains 'crlf drift does not report run.sh' 'run.sh'

lf_drift="$temporary_directory/lf-drift"
init_repo "$lf_drift"
printf 'seed\n' >"$lf_drift/seed.txt"
commit_all "$lf_drift"
stage_stale_crlf_blob "$lf_drift" 'stale.sh'
stage_stale_crlf_blob "$lf_drift" 'dir with space/stale.txt'
git -C "$lf_drift" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm 'stale'
run_case 'eol=lf and text files committed with CRLF blobs fail' 1 "$lf_drift"
expect_contains 'lf drift reports stale.sh' 'stale.sh'
expect_contains 'lf drift reports the space path whole' 'dir with space/stale.txt'
expect_contains 'error annotation' '::error::Index-level EOL drift.'

binary="$temporary_directory/binary"
init_repo "$binary"
printf 'seed\n' >"$binary/seed.txt"
commit_all "$binary"
stage_stale_crlf_blob "$binary" 'data.bin'
git -C "$binary" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm 'binary'
run_case '-text file with CRLF bytes is clean' 0 "$binary"

scoped="$temporary_directory/scoped"
init_repo "$scoped"
mkdir -p -- "$scoped/keep"
printf 'echo ok\n' >"$scoped/keep/ok.sh"
commit_all "$scoped"
stage_stale_crlf_blob "$scoped" 'skip/stale.sh'
git -C "$scoped" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm 'stale'
PATHS='keep' run_case 'PATHS excludes an out-of-scope drifted file' 0 "$scoped"
PATHS=$'skip\n' run_case 'newline-separated PATHS still fails an in-scope drifted file' 1 "$scoped"
expect_contains 'scoped scan reports skip/stale.sh' 'skip/stale.sh'
unset PATHS

index_before="$(git -C "$crlf_drift" ls-files --stage)"
run_case 'drift run for the read-only check' 1 "$crlf_drift"
index_after="$(git -C "$crlf_drift" ls-files --stage)"
if [[ "$index_before" != "$index_after" || -e "$crlf_drift/.git/index.lock" ]]; then
  printf 'FAIL: the check changed the index or left index.lock\n' >&2
  failures=$((failures + 1))
else
  printf 'PASS: the check leaves the index unchanged\n'
fi

if [[ "$failures" -ne 0 ]]; then
  printf 'FAIL: %s line-ending test(s) failed\n' "$failures" >&2
  exit 1
fi
echo 'All line-ending tests passed.'
