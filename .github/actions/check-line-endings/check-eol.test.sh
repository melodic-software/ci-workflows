#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG_COUNT PATHS
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

clean_message='Index EOL clean — no stale blobs.'
drift_message="Fix: run 'git add --renormalize -- <file>' for each file below, then commit. Not a fix: "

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
  local repo="$1" attributes="$2"
  mkdir -p -- "$repo"
  git -C "$repo" init -q
  git -C "$repo" config core.autocrlf false
  if [[ -n "$attributes" ]]; then
    printf '%s\n' "$attributes" >"$repo/.gitattributes"
  fi
}

commit_index() {
  local repo="$1"
  git -C "$repo" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm 'test'
}

commit_all() {
  local repo="$1"
  git -C "$repo" add -A
  commit_index "$repo"
}

stage_unnormalized() {
  local repo="$1" path="$2" blob
  blob="$(git -C "$repo" hash-object -w --no-filters -- "$path")"
  git -C "$repo" update-index --add --cacheinfo "100644,$blob,$path"
}

shim_lf="$temporary_directory/shim-lf"
init_repo "$shim_lf" '*.cmd text eol=crlf'
printf '@echo off\r\necho ok\r\n' >"$shim_lf/run.cmd"
commit_all "$shim_lf"
run_case 'text eol=crlf file stored as LF passes' 0 "$shim_lf"
expect_contains 'normalized eol=crlf file prints success' "$clean_message"

text_crlf="$temporary_directory/text-crlf"
init_repo "$text_crlf" '*.txt text'
commit_all "$text_crlf"
printf 'one\r\ntwo\r\n' >"$text_crlf/notes.txt"
stage_unnormalized "$text_crlf" notes.txt
commit_index "$text_crlf"
run_case 'text file stored with CRLF in the index fails' 1 "$text_crlf"
expect_contains 'drift error annotation' "$drift_message"
expect_contains 'text CRLF blob is listed' 'notes.txt (index=crlf, expected=lf)'
git -C "$text_crlf" add --renormalize -- notes.txt
commit_index "$text_crlf"
run_case 'the stated fix clears the drift' 0 "$text_crlf"

shim_crlf="$temporary_directory/shim-crlf"
init_repo "$shim_crlf" '*.cmd text eol=crlf'
commit_all "$shim_crlf"
printf '@echo off\r\necho stale\r\n' >"$shim_crlf/run.cmd"
stage_unnormalized "$shim_crlf" run.cmd
commit_index "$shim_crlf"
run_case 'text eol=crlf file stored with CRLF in the index fails' 1 "$shim_crlf"
expect_contains 'eol=crlf CRLF blob is listed' 'run.cmd (index=crlf, expected=lf)'

eol_only="$temporary_directory/eol-only"
init_repo "$eol_only" '*.cmd eol=crlf'
commit_all "$eol_only"
printf '@echo off\r\necho stale\r\n' >"$eol_only/run.cmd"
stage_unnormalized "$eol_only" run.cmd
commit_index "$eol_only"
run_case 'eol=crlf alone implies text and fails a CRLF blob' 1 "$eol_only"
expect_contains 'eol-only CRLF blob is listed' 'run.cmd (index=crlf, expected=lf)'

auto_crlf="$temporary_directory/auto-crlf"
init_repo "$auto_crlf" '*.txt text=auto'
commit_all "$auto_crlf"
printf 'one\r\ntwo\r\n' >"$auto_crlf/notes.txt"
stage_unnormalized "$auto_crlf" notes.txt
printf 'one\r\ntwo\n' >"$auto_crlf/mixed.txt"
stage_unnormalized "$auto_crlf" mixed.txt
commit_index "$auto_crlf"
run_case 'text=auto file with a CRLF or mixed blob fails' 1 "$auto_crlf"
expect_contains 'text=auto CRLF blob is listed' 'notes.txt (index=crlf, expected=lf)'
expect_contains 'text=auto mixed blob is listed' 'mixed.txt (index=mixed, expected=lf)'

not_text="$temporary_directory/not-text"
init_repo "$not_text" $'* text=auto\n*.dat -text\n*.bin binary'
commit_all "$not_text"
printf 'one\r\ntwo\r\n' >"$not_text/blob.dat"
printf 'one\r\ntwo\r\n' >"$not_text/blob.bin"
stage_unnormalized "$not_text" blob.dat
stage_unnormalized "$not_text" blob.bin
commit_index "$not_text"
run_case '-text and binary CRLF blobs are skipped' 0 "$not_text"
expect_contains 'non-text tree prints success' "$clean_message"

unspecified="$temporary_directory/unspecified"
init_repo "$unspecified" '.gitattributes text'
printf 'one\r\ntwo\r\n' >"$unspecified/notes.txt"
commit_all "$unspecified"
run_case 'CRLF blob without a text attribute is skipped' 0 "$unspecified"
expect_contains 'unspecified tree prints success' "$clean_message"

expect_nothing_checked() {
  expect_contains "$1 names the cause" "$2, so nothing was checked"
  expect_contains "$1 names the fix" 'Fix: if a change removed the file or its rules, undo that change. Otherwise add this repository to the components `repository-text` and `editorconfig` in distribution/sync-manifest.yml of melodic-software/standards'
  expect_contains "$1 names what is not a fix" 'Not a fix: copying the file by hand'
}

gained="$temporary_directory/gained"
init_repo "$gained" ''
printf 'one\r\ntwo\r\n' >"$gained/notes.txt"
commit_all "$gained"
cp -- "$(git -C "$action_dir" rev-parse --show-toplevel)/.gitattributes" "$gained/.gitattributes"
run_case 'an untracked .gitattributes is no rule' 2 "$gained"
expect_nothing_checked 'missing file' 'this repository has no tracked .gitattributes'
git -C "$gained" add .gitattributes
run_case 'the CRLF blob fails once the repository gained the shared .gitattributes' 1 "$gained"
expect_contains 'gained rules list the CRLF blob' 'notes.txt (index=crlf, expected=lf)'

nested_rules="$temporary_directory/nested-rules"
init_repo "$nested_rules" ''
mkdir -p -- "$nested_rules/docs"
printf '*.md text\n' >"$nested_rules/docs/.gitattributes"
printf 'one\n' >"$nested_rules/docs/a.md"
commit_all "$nested_rules"
run_case 'a rule below the root counts' 0 "$nested_rules"
PATHS=':/docs/.gitattributes' run_case 'a rule outside PATHS counts' 0 "$nested_rules"

for attributes in '*.md diff=markdown' '* -text' '*.cmd text eol=crlf' '# * text=auto'; do
  no_rules="$(mktemp -d "$temporary_directory/no-rules.XXXXXX")"
  init_repo "$no_rules" "$attributes"
  printf 'one\r\n' >"$no_rules/notes.txt"
  commit_all "$no_rules"
  run_case "only '$attributes' is no rule" 2 "$no_rules"
  expect_nothing_checked "'$attributes'" 'no tracked .gitattributes sets text, text=auto or eol for any tracked file'
done

mixed="$temporary_directory/mixed"
init_repo "$mixed" $'* text=auto eol=lf\n*.cmd text eol=crlf\n*.png binary'
mkdir -p -- "$mixed/bin dir"
printf '@echo off\r\necho ok\r\n' >"$mixed/ok.cmd"
printf '#!/usr/bin/env bash\necho ok\n' >"$mixed/ok.sh"
commit_all "$mixed"
printf '#!/usr/bin/env bash\r\necho stale\r\n' >"$mixed/bin dir/stale file.sh"
stage_unnormalized "$mixed" 'bin dir/stale file.sh'
commit_index "$mixed"
run_case 'mixed tree fails only the stale text blob' 1 "$mixed"
expect_contains 'mixed lists the stale blob whose path has spaces' 'bin dir/stale file.sh (index=crlf, expected=lf)'
expect_not_contains 'mixed does not list the normalized eol=crlf shim' 'ok.cmd'
expect_not_contains 'mixed does not list the LF script' 'ok.sh'

newline="$temporary_directory/newline"
init_repo "$newline" '* text=auto eol=lf'
commit_all "$newline"
newline_name=$'a\n::error::spoofed.txt'
printf 'one\r\ntwo\r\n' >"$newline/$newline_name"
stage_unnormalized "$newline" "$newline_name"
commit_index "$newline"
run_case 'a stale blob whose name holds a newline fails' 1 "$newline"
expect_contains 'its name cannot start a workflow command' "- a\$'\n'::error::spoofed.txt (index=crlf, expected=lf)"

percent="$temporary_directory/percent"
init_repo "$percent" '* text=auto eol=lf'
commit_all "$percent"
printf 'one\r\n' >"$percent/100%.txt"
stage_unnormalized "$percent" '100%.txt'
commit_index "$percent"
run_case 'a stale blob whose name holds a percent sign fails' 1 "$percent"
expect_contains 'its name is the one that the fix needs' '- 100%.txt (index=crlf, expected=lf)'

scoped="$temporary_directory/scoped"
init_repo "$scoped" '* text=auto eol=lf'
mkdir -p -- "$scoped/keep" "$scoped/skip"
printf 'keep\n' >"$scoped/keep/ok.txt"
commit_all "$scoped"
printf 'one\r\ntwo\r\n' >"$scoped/skip/stale.txt"
stage_unnormalized "$scoped" skip/stale.txt
commit_index "$scoped"
PATHS='keep' run_case 'PATHS excludes an out-of-scope stale blob' 0 "$scoped"
expect_contains 'scoped scan is clean' "$clean_message"
PATHS='skip' run_case 'PATHS still fails an in-scope stale blob' 1 "$scoped"
expect_contains 'scoped scan lists skip/stale.txt' 'skip/stale.txt (index=crlf, expected=lf)'
PATHS="$temporary_directory" run_case 'a path outside the repository is an error, not a clean result' 2 "$scoped"
expect_contains 'git failure says nothing was checked' 'so nothing was checked'
expect_not_contains 'git failure does not report a clean index' "$clean_message"

if [[ "$failures" -ne 0 ]]; then
  printf 'FAIL: %s line-ending test(s) failed\n' "$failures" >&2
  exit 1
fi
echo 'All line-ending tests passed.'
