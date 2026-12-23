#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
# shellcheck source=../_shared/shell-files.fixture.sh
source "$action_directory/../_shared/shell-files.fixture.sh"
repository="$temporary_directory/repository with spaces"
fake_bin="$temporary_directory/bin"
captures="$temporary_directory/captures"
mkdir -p -- "$repository/empty" "$repository/nested" "$repository/raw" "$fake_bin" "$captures"

cat >"$fake_bin/shellcheck" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
# Batches run concurrently under the fan-out, so the invocation counter is
# taken under a lock file that bash's noclobber creates with O_EXCL. A mkdir
# lock is not exclusive: uutils mkdir stats first and reports success when a
# concurrent mkdir wins the race.
until (set -C && : >"$CAPTURE_DIR/.lock") 2>/dev/null; do sleep 0.01; done
count=0
[[ ! -f "$CAPTURE_DIR/count" ]] || read -r count <"$CAPTURE_DIR/count"
count=$((count + 1))
printf '%s\n' "$count" >"$CAPTURE_DIR/count"
rm -f -- "$CAPTURE_DIR/.lock"
printf '%s\0' "$@" >"$CAPTURE_DIR/$count.args"
printf 'fake shellcheck invocation %s\n' "$count"
# FAKE_STATUS applies to every invocation. With FAKE_STATUS_MATCH set to
# `substring=code[,substring=code...]`, an invocation exits with the code of
# the first pair whose substring appears in its arguments and 0 otherwise, so
# one fan-out run can give different batches different results.
if [[ -n "${FAKE_STATUS_MATCH:-}" ]]; then
  IFS=',' read -r -a pairs <<<"$FAKE_STATUS_MATCH"
  for pair in "${pairs[@]}"; do
    for arg in "$@"; do
      [[ "$arg" == *"${pair%%=*}"* ]] && exit "${pair#*=}"
    done
  done
  exit 0
fi
exit "${FAKE_STATUS:-0}"
FAKE
chmod +x "$fake_bin/shellcheck"

printf 'shell=bash\n' >"$repository/.shellcheckrc"
printf '#!/usr/bin/env bash\ntrue\n' >"$repository/script.sh"
printf '#!/usr/bin/env bash\ntrue\n' >"$repository/nested/tool.bash"
printf 'source ~/.bashrc.local\n' >"$repository/dot_bashrc"
printf 'source ~/.bash_profile.local\n' >"$repository/dot bash profile"
printf '#!/usr/bin/env bash\ntrue\n' >"$repository/raw/untracked.sh"
printf 'ignored*\nraw/\n' >"$repository/.gitignore"
printf 'source ignored\n' >"$repository/ignored_extensionless"

write_commands "$repository/.config/bin"
mkdir -p -- "$repository/raw/bin"
printf '#!/bin/sh\n' >"$repository/raw/bin/untracked-command"

git -C "$repository" init -q
git -C "$repository" -c core.autocrlf=false add \
  .shellcheckrc script.sh nested/tool.bash dot_bashrc 'dot bash profile' .gitignore .config

reset_captures() {
  rm -f -- "${captures:?}"/*
}

run_action() {
  local expected_status="$1"
  shift
  local actual_status output
  reset_captures
  set +e
  output="$(
    cd "$repository"
    env \
      CAPTURE_DIR="$captures" \
      EXCLUDE='' \
      EXTRA_EXCLUDE_CODES='' \
      EXTRA_GLOBS='' \
      FAKE_STATUS=0 \
      FAKE_STATUS_MATCH='' \
      FILES='' \
      FILES_FROM='' \
      PATH="$fake_bin:$PATH" \
      PATHS='' \
      RCFILE=.shellcheckrc \
      SEVERITY='' \
      SHELLCHECK_BATCH_SIZE=40 \
      SHELLCHECK_JOBS=4 \
      "$@" \
      bash "$action_directory/run.sh" 2>&1
  )"
  actual_status=$?
  set -e
  if [[ "$actual_status" != "$expected_status" ]]; then
    printf 'FAIL: expected status %s, got %s\n%s\n' "$expected_status" "$actual_status" "$output" >&2
    return 1
  fi
  ACTION_OUTPUT="$output"
}

load_args() {
  local invocation="$1"
  captured_args=()
  mapfile -d '' -t captured_args <"$captures/$invocation.args"
}

append_file_args() {
  local -n into="$1"
  local arg
  for arg in "${captured_args[@]}"; do
    [[ "$arg" == --* ]] || into+=("$arg")
  done
}

assert_contains() {
  local name="$1" expected="$2"
  shift 2
  local actual
  for actual in "$@"; do
    [[ "$actual" != "$expected" ]] || {
      printf 'PASS: %s\n' "$name"
      return 0
    }
  done
  printf 'FAIL: %s did not contain %q\n' "$name" "$expected" >&2
  return 1
}

assert_not_contains() {
  local name="$1" unexpected="$2"
  shift 2
  local actual
  for actual in "$@"; do
    [[ "$actual" != "$unexpected" ]] || {
      printf 'FAIL: %s unexpectedly contained %q\n' "$name" "$unexpected" >&2
      return 1
    }
  done
  printf 'PASS: %s\n' "$name"
}

assert_unmatched_globs_warned() {
  local expected actual
  expected="$(printf '%s\n' "$@")"
  actual="$(sed -n "s/^::warning::shellcheck: extra-globs entry '\(.*\)' matches no tracked file.*/\1/p" <<<"$ACTION_OUTPUT")"
  if [[ "$actual" != "$expected" ]]; then
    printf 'FAIL: expected a warning for each of [%s], got [%s]\n' "$expected" "$actual" >&2
    return 1
  fi
  printf 'PASS: warned for %s unmatched extra-globs entries\n' "$#"
}

run_action 0
load_args 1
[[ ! -e "$captures/2.args" ]]
assert_contains 'default discovery keeps tracked .sh' script.sh "${captured_args[@]}"
assert_contains 'default discovery keeps tracked .bash' nested/tool.bash "${captured_args[@]}"
assert_not_contains 'default discovery skips an extensionless file without a shebang' dot_bashrc "${captured_args[@]}"
assert_not_contains 'default discovery skips raw untracked files' raw/untracked.sh "${captured_args[@]}"

assert_only_shell_commands 'default discovery' .config/bin "${captured_args[@]}"
assert_not_contains 'default discovery skips an untracked command' raw/bin/untracked-command "${captured_args[@]}"

printf '#!/bin/sh\n' >"$repository/--help"
git -C "$repository" -c core.autocrlf=false add -- --help
run_action 0
load_args 1
assert_option_like_file_is_an_operand --help "${captured_args[@]}"
git -C "$repository" rm -q --cached -- --help
rm -f -- "$repository/--help"

run_action 0 FILES=$'.config/bin/posix\n.config/bin/node-tool\n.config/bin/gone'
load_args 1
assert_contains 'explicit list checks a listed extensionless script' .config/bin/posix "${captured_args[@]}"
assert_not_contains 'explicit list skips a listed node script' .config/bin/node-tool "${captured_args[@]}"
assert_not_contains 'explicit list skips a deleted extensionless path' .config/bin/gone "${captured_args[@]}"

run_action 0 EXTRA_GLOBS=$'dot_bash*\n.config/bin/posix' EXTRA_EXCLUDE_CODES=SC1090
load_args 1
assert_contains 'a shebang file named by extra-globs stays in the strict lane' .config/bin/posix "${captured_args[@]}"
load_args 2
assert_not_contains 'a shebang file named by extra-globs leaves the extra lane' .config/bin/posix "${captured_args[@]}"

run_action 0 EXCLUDE=.config
load_args 1
assert_not_contains 'path exclusion drops a discovered command' .config/bin/posix "${captured_args[@]}"

run_action 0 \
  EXTRA_GLOBS=$'dot_bash*\ndot bash*' \
  EXTRA_EXCLUDE_CODES=SC1090,SC1091 \
  SEVERITY=warning
load_args 1
assert_contains 'standard lane retains configured severity' --severity=warning "${captured_args[@]}"
assert_not_contains 'standard lane does not inherit extra suppressions' --exclude=SC1090,SC1091 "${captured_args[@]}"
load_args 2
assert_contains 'extra glob selects extensionless file' dot_bashrc "${captured_args[@]}"
assert_contains 'one pathspec line preserves spaces' 'dot bash profile' "${captured_args[@]}"
assert_contains 'extra lane receives scoped suppressions' --exclude=SC1090,SC1091 "${captured_args[@]}"

run_action 0 \
  PATHS=empty \
  EXTRA_GLOBS=dot_bashrc \
  EXTRA_EXCLUDE_CODES=SC1090,SC1091
load_args 1
[[ ! -e "$captures/2.args" ]]
assert_contains 'extra-only discovery checks an extensionless file' dot_bashrc "${captured_args[@]}"
assert_contains 'extra-only discovery keeps scoped suppressions' --exclude=SC1090,SC1091 "${captured_args[@]}"

run_action 0 PATHS=empty EXTRA_GLOBS=does-not-match
[[ ! -e "$captures/1.args" ]]
grep -F 'No shell scripts to check.' <<<"$ACTION_OUTPUT" >/dev/null
assert_unmatched_globs_warned does-not-match
printf 'PASS: empty primary and extra discovery exits cleanly\n'

find_output="$temporary_directory/find-output"
run_action 0 FIND_ONLY=true GITHUB_OUTPUT="$find_output" RCFILE=absent.shellcheckrc
[[ ! -e "$captures/1.args" && "$(<"$find_output")" == found=true ]]
printf 'PASS: a search reports the shell scripts without reading settings or running ShellCheck\n'
: >"$find_output"
run_action 0 FIND_ONLY=true GITHUB_OUTPUT="$find_output" PATHS=empty
[[ ! -s "$find_output" ]]
grep -F 'No shell scripts to check.' <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: a search without shell scripts reports none\n'

run_action 0 EXTRA_GLOBS=$'dot_bash*\ngone-100%\nraw/untracked.sh\r\n:(exclude)*.sh'
load_args 2
assert_contains 'an unmatched extra glob keeps the matching ones' dot_bashrc "${captured_args[@]}"
assert_unmatched_globs_warned gone-100%25 raw/untracked.sh

run_action 0 FILES=script.sh EXTRA_GLOBS='dot_bash*'
assert_unmatched_globs_warned

run_action 0 EXTRA_GLOBS=$'*.sh\ndot_bash*'
load_args 1
assert_contains 'overlap keeps normal file in strict lane' script.sh "${captured_args[@]}"
load_args 2
assert_not_contains 'overlap removes normal file from extra lane' script.sh "${captured_args[@]}"
assert_contains 'overlap still keeps extensionless extra' dot_bashrc "${captured_args[@]}"

run_action 0 EXTRA_GLOBS='ignored*'
load_args 1
[[ ! -e "$captures/2.args" ]]
assert_not_contains 'extra discovery does not include ignored untracked files' ignored_extensionless "${captured_args[@]}"

run_action 0 PATHS=raw
load_args 1
assert_contains 'explicit roots preserve raw untracked discovery' raw/untracked.sh "${captured_args[@]}"
assert_contains 'explicit roots find an untracked command' raw/bin/untracked-command "${captured_args[@]}"

run_action 0 PATHS=.config
load_args 1
assert_only_shell_commands 'an explicit root' .config/bin "${captured_args[@]}"

run_action 0 \
  EXCLUDE=profile \
  EXTRA_GLOBS=$'dot_bash*\ndot bash*'
load_args 2
assert_contains 'path exclusion retains other extras' dot_bashrc "${captured_args[@]}"
assert_not_contains 'path exclusion also filters extras' 'dot bash profile' "${captured_args[@]}"

run_action 2 EXTRA_EXCLUDE_CODES=SC1090,SC1091
[[ ! -e "$captures/1.args" ]]
grep -F 'extra-exclude-codes requires at least one extra-globs entry' <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: orphaned extra suppressions fail closed\n'

run_action 2 EXTRA_GLOBS=dot_bashrc EXTRA_EXCLUDE_CODES='SC1090, SC1091'
[[ ! -e "$captures/1.args" ]]
grep -F 'must be comma-separated SC codes' <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: malformed suppression list fails closed\n'

run_action 2 EXTRA_GLOBS=':(attr'
[[ ! -e "$captures/1.args" ]]
grep -F "shellcheck: git could not read an 'extra-globs' entry" <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: invalid extra pathspec fails closed before ShellCheck\n'

run_action 1 EXTRA_GLOBS=dot_bashrc FAKE_STATUS=1
[[ -e "$captures/1.args" && -e "$captures/2.args" ]]
printf 'PASS: ShellCheck findings propagate after both lanes run\n'

for spelling in $'script.sh\nnested/tool.bash' 'script.sh nested/tool.bash'; do
  run_action 0 FILES="$spelling"
  load_args 1
  [[ ! -e "$captures/2.args" ]]
  assert_contains 'explicit list checks the listed .sh' script.sh "${captured_args[@]}"
  assert_contains 'explicit list checks the listed .bash' nested/tool.bash "${captured_args[@]}"
  assert_contains 'explicit list keeps the rcfile' --rcfile=.shellcheckrc "${captured_args[@]}"
done
printf 'PASS: newline- and space-separated lists select the same files\n'

run_action 0 FILES=$'script.sh\nmissing/gone.sh\n.shellcheckrc\nnested/tool.bash'
load_args 1
[[ ! -e "$captures/2.args" ]]
assert_contains 'mixed list keeps the files that exist' script.sh "${captured_args[@]}"
assert_contains 'mixed list keeps the second existing file' nested/tool.bash "${captured_args[@]}"
assert_not_contains 'mixed list skips a deleted path' missing/gone.sh "${captured_args[@]}"
assert_not_contains 'mixed list skips a non-shell path' .shellcheckrc "${captured_args[@]}"

run_action 0 FILES=$'docs/README.md\nmissing/gone.sh'
[[ ! -e "$captures/1.args" ]]
grep -F '::notice::shellcheck: files listed 2 path(s); none of them is an existing shell script.' \
  <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: a list that keeps nothing prints a notice and exits 0\n'

# shellcheck disable=SC2016  # the unexpanded `$(touch PWNED)` literal is the fixture under test.
run_action 0 FILES='*.sh $(touch PWNED).sh'
[[ ! -e "$captures/1.args" ]]
[[ ! -e "$repository/PWNED" ]]
grep -F '::notice::shellcheck: files listed 3 path(s); none of them is an existing shell script.' \
  <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: a metacharacter in the list is neither globbed nor evaluated\n'

run_action 0 FILES=script.sh PATHS=raw
load_args 1
assert_contains 'files wins over paths' script.sh "${captured_args[@]}"
assert_not_contains 'files suppresses the paths walk' raw/untracked.sh "${captured_args[@]}"
run_action 0 FILES='' PATHS=raw
load_args 1
assert_contains 'a blank list falls back to the paths roots' raw/untracked.sh "${captured_args[@]}"
assert_not_contains 'the paths walk is unchanged by the new input' script.sh "${captured_args[@]}"

run_action 0 FILES=raw/untracked.sh
load_args 1
assert_contains 'an explicit list checks an untracked file' raw/untracked.sh "${captured_args[@]}"

run_action 0 EXCLUDE=nested FILES=$'script.sh\nnested/tool.bash'
load_args 1
assert_contains 'path exclusion retains the other listed file' script.sh "${captured_args[@]}"
assert_not_contains 'path exclusion applies to an explicit list' nested/tool.bash "${captured_args[@]}"

run_action 0 SHELLCHECK_BATCH_SIZE=1 FILES=$'script.sh\nscript.sh script.sh'
load_args 1
[[ ! -e "$captures/2.args" ]]
listed_files=()
append_file_args listed_files
if [[ ${#listed_files[@]} -ne 1 ]]; then
  printf 'FAIL: expected one deduplicated file, got %s\n' "${#listed_files[@]}" >&2
  exit 1
fi
printf 'PASS: a repeated path in the list is checked once\n'

run_action 0 FILES=$'script.sh\ndot_bashrc' EXTRA_GLOBS=$'dot_bash*\ndot bash*'
load_args 2
[[ ! -e "$captures/3.args" ]]
assert_contains 'the extra lane keeps a listed extensionless file' dot_bashrc "${captured_args[@]}"
assert_not_contains 'the extra lane drops an unlisted match' 'dot bash profile' "${captured_args[@]}"
run_action 0 FILES=script.sh EXTRA_GLOBS=$'dot_bash*\ndot bash*'
load_args 1
[[ ! -e "$captures/2.args" ]]
assert_contains 'the standard lane still runs when the extra lane is empty' script.sh "${captured_args[@]}"

run_action 2 SHELLCHECK_JOBS=0
[[ ! -e "$captures/1.args" ]]
grep -F 'must be positive integers' <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: a non-positive fan-out knob fails closed before ShellCheck\n'

for hostile in auto -1 '4 4' ' ' 04x 1e3; do
  run_action 2 SHELLCHECK_JOBS="$hostile"
  [[ ! -e "$captures/1.args" ]]
  grep -F 'must be positive integers' <<<"$ACTION_OUTPUT" >/dev/null
  run_action 2 SHELLCHECK_BATCH_SIZE="$hostile"
  [[ ! -e "$captures/1.args" ]]
  grep -F 'must be positive integers' <<<"$ACTION_OUTPUT" >/dev/null
done
printf 'PASS: a hostile ambient fan-out value fails closed on either knob\n'

cpu_max="$temporary_directory/cpu.max"
printf 'max 100000\n' >"$cpu_max"
unquoted_jobs="$(env -u OMP_NUM_THREADS -u OMP_THREAD_LIMIT nproc)"
((unquoted_jobs <= 4)) || unquoted_jobs=4
run_action 0 SHELLCHECK_JOBS='' SHELLCHECK_BATCH_SIZE='' SHELLCHECK_CPU_MAX_FILE="$cpu_max"
grep -F "in batches of 40 across $unquoted_jobs process(es)" <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: an empty ambient fan-out value reads as unset and takes the default\n'

for case in '200000 100000=2' '150000 100000=2' '100000 100000=1' '800000 100000=4'; do
  printf '%s\n' "${case%=*}" >"$cpu_max"
  expected="${case##*=}"
  ((expected <= unquoted_jobs)) || expected=$unquoted_jobs
  run_action 0 SHELLCHECK_JOBS='' SHELLCHECK_CPU_MAX_FILE="$cpu_max"
  grep -F "across $expected process(es)" <<<"$ACTION_OUTPUT" >/dev/null
done
run_action 0 SHELLCHECK_JOBS='' SHELLCHECK_CPU_MAX_FILE="$temporary_directory/missing"
grep -F "across $unquoted_jobs process(es)" <<<"$ACTION_OUTPUT" >/dev/null
run_action 0 SHELLCHECK_JOBS='' SHELLCHECK_CPU_MAX_FILE="$temporary_directory/missing" \
  OMP_NUM_THREADS=64 OMP_THREAD_LIMIT=1
grep -F "across $unquoted_jobs process(es)" <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: unset jobs follow the cgroup CPU quota, capped at 4\n'

run_action 0 SHELLCHECK_BATCH_SIZE=1 SHELLCHECK_JOBS=2 EXCLUDE=.config EXTRA_GLOBS=dot_bashrc
[[ -e "$captures/3.args" && ! -e "$captures/4.args" ]]
batch_files=()
for invocation in 1 2; do
  load_args "$invocation"
  assert_contains "single-file batch $invocation keeps the rcfile" --rcfile=.shellcheckrc "${captured_args[@]}"
  append_file_args batch_files
done
[[ ${#batch_files[@]} -eq 2 ]]
assert_contains 'single-file batches cover script.sh' script.sh "${batch_files[@]}"
assert_contains 'single-file batches cover nested/tool.bash' nested/tool.bash "${batch_files[@]}"
load_args 3
assert_contains 'extra lane starts only after the standard batches finish' dot_bashrc "${captured_args[@]}"

git -C "$repository" rm -rq --cached .config
mkdir -p -- "$repository/fanout"
for i in $(seq -w 1 85); do
  printf '#!/usr/bin/env bash\ntrue\n' >"$repository/fanout/f$i.sh"
done
git -C "$repository" -c core.autocrlf=false add fanout
run_action 0 EXTRA_GLOBS=dot_bashrc
[[ -e "$captures/4.args" && ! -e "$captures/5.args" ]]
grep -F 'in batches of 40 across 4 process(es)' <<<"$ACTION_OUTPUT" >/dev/null
all_files=()
for invocation in 1 2 3; do
  load_args "$invocation"
  assert_contains "batch $invocation carries the rcfile" --rcfile=.shellcheckrc "${captured_args[@]}"
  append_file_args all_files
done
assert_contains 'fan-out covers the first new file' fanout/f01.sh "${all_files[@]}"
assert_contains 'fan-out covers the last new file' fanout/f85.sh "${all_files[@]}"
assert_contains 'fan-out keeps the pre-existing scripts' script.sh "${all_files[@]}"
if [[ ${#all_files[@]} -ne 87 || "$(printf '%s\n' "${all_files[@]}" | sort -u | wc -l | tr -d ' ')" -ne 87 ]]; then
  printf 'FAIL: expected 87 distinct files across the batches, got %s\n' "${#all_files[@]}" >&2
  exit 1
fi
printf 'PASS: batches partition the file list without duplication\n'
load_args 4
assert_contains 'extra lane runs after the fanned-out standard lane' dot_bashrc "${captured_args[@]}"
if [[ "$(grep -c '^fake shellcheck invocation' <<<"$ACTION_OUTPUT")" -ne 4 ]]; then
  printf 'FAIL: expected every batch output to be replayed once\n%s\n' "$ACTION_OUTPUT" >&2
  exit 1
fi
printf 'PASS: every batch output is replayed exactly once\n'

run_action 2 FAKE_STATUS_MATCH='fanout/f50.sh=2,fanout/f01.sh=1'
printf 'PASS: the most severe batch status is the action status\n'
run_action 1 FAKE_STATUS_MATCH='fanout/f50.sh=1'
printf 'PASS: findings in one batch fail the action when the other batches are clean\n'

grep -F "FILES: ''" "$action_directory/action.yml" >/dev/null
grep -F "FILES_FROM: ''" "$action_directory/action.yml" >/dev/null
grep -F "EXTRA_GLOBS: ''" "$action_directory/action.yml" >/dev/null
grep -F "EXTRA_EXCLUDE_CODES: ''" "$action_directory/action.yml" >/dev/null
grep -F "OPTIONS_JSON: \${{ inputs.options-json }}" "$action_directory/action.yml" >/dev/null
grep -F "run: bash \"\$GITHUB_ACTION_PATH/run.sh\"" "$action_directory/action.yml" >/dev/null
printf 'PASS: action metadata forwards options-json to the tested runner\n'

printf '#!/usr/bin/env bash\ntrue\n' >"$repository/nested/space script.sh"
files_from_list="$temporary_directory/files-from.txt"
printf 'script.sh\r\n\n  \nnested/space script.sh\nmissing/gone.sh\n.shellcheckrc\ndot bash profile\nscript.sh\n' >"$files_from_list"
run_action 0 FILES_FROM="$files_from_list" PATHS=raw EXTRA_GLOBS=$'dot_bash*\ndot bash*'
load_args 1
assert_contains 'files-from checks listed .sh' script.sh "${captured_args[@]}"
assert_contains 'files-from preserves spaces in shell paths' 'nested/space script.sh' "${captured_args[@]}"
assert_not_contains 'files-from skips deleted paths' missing/gone.sh "${captured_args[@]}"
assert_not_contains 'files-from skips non-shell paths' .shellcheckrc "${captured_args[@]}"
assert_not_contains 'files-from suppresses paths walk' raw/untracked.sh "${captured_args[@]}"
load_args 2
[[ ! -e "$captures/3.args" ]]
assert_contains 'files-from narrows extra lane including paths with spaces' 'dot bash profile' "${captured_args[@]}"
assert_not_contains 'files-from drops unlisted extra lane match' dot_bashrc "${captured_args[@]}"

empty_files_from="$temporary_directory/empty-files-from.txt"
printf '   \n\n' >"$empty_files_from"
run_action 0 FILES_FROM="$empty_files_from" PATHS=raw
load_args 1
assert_contains 'blank files-from falls back to paths walk' raw/untracked.sh "${captured_args[@]}"
assert_not_contains 'blank files-from does not run git discovery over paths' script.sh "${captured_args[@]}"

non_shell_from="$temporary_directory/non-shell-from.txt"
printf 'docs/README.md\nmissing/gone.sh\n' >"$non_shell_from"
run_action 0 FILES_FROM="$non_shell_from"
[[ ! -e "$captures/1.args" ]]
grep -F '::notice::shellcheck: files listed 2 path(s); none of them is an existing shell script.' \
  <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: files-from with no surviving shell scripts prints a notice and exits 0\n'

run_action 2 FILES=script.sh FILES_FROM="$files_from_list"
[[ ! -e "$captures/1.args" ]]
grep -F 'files and files-from cannot both be set' <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: setting both files and files-from fails closed\n'

run_action 2 FILES_FROM="$temporary_directory/does-not-exist.txt"
[[ ! -e "$captures/1.args" ]]
grep -F 'files-from file not found or not readable' <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: missing files-from fails closed\n'

run_action 2 FILES_FROM="$repository/empty"
[[ ! -e "$captures/1.args" ]]
grep -F 'files-from file not found or not readable' <<<"$ACTION_OUTPUT" >/dev/null
printf 'PASS: directory files-from fails closed\n'

large_files_from="$temporary_directory/large-files-from.txt"
{
  printf 'script.sh\n'
  printf 'nested/tool.bash\n'
  for i in $(seq -w 1 85); do
    printf 'fanout/f%s.sh\n' "$i"
  done
  for i in $(seq -w 1 2200); do
    printf 'plugins/category/skill-name/very-long-subpath-padding/nonexistent-entry-%s.md\n' "$i"
  done
} >"$large_files_from"
large_bytes="$(wc -c <"$large_files_from" | tr -d ' ')"
if ((large_bytes <= 131072)); then
  printf 'FAIL: expected large files-from fixture > 131072 bytes, got %s\n' "$large_bytes" >&2
  exit 1
fi
run_action 0 FILES_FROM="$large_files_from"
[[ -e "$captures/3.args" && ! -e "$captures/4.args" ]]
large_checked=()
for invocation in 1 2 3; do
  load_args "$invocation"
  append_file_args large_checked
done
assert_contains 'oversized files-from checks script.sh' script.sh "${large_checked[@]}"
assert_contains 'oversized files-from checks nested/tool.bash' nested/tool.bash "${large_checked[@]}"
assert_contains 'oversized files-from checks fanout/f85.sh' fanout/f85.sh "${large_checked[@]}"
if [[ ${#large_checked[@]} -ne 87 ]]; then
  printf 'FAIL: expected 87 checked files from oversized files-from, got %s\n' "${#large_checked[@]}" >&2
  exit 1
fi
printf 'PASS: files-from handles lists larger than the 128 KiB env limit (%s bytes)\n' "$large_bytes"

run_action 2 PATHS=does-not-exist
grep -F "shellcheck: find could not search an entry of 'paths'" <<<"$ACTION_OUTPUT" >/dev/null
[[ ! -e "$captures/1.args" ]]
printf 'PASS: failing path discovery exits non-zero\n'

grep -F "SHELLCHECK_BATCH_SIZE: '40'" "$action_directory/action.yml" >/dev/null
grep -F "SHELLCHECK_JOBS: ''" "$action_directory/action.yml" >/dev/null
grep -F "SHELLCHECK_CPU_MAX_FILE: ''" "$action_directory/action.yml" >/dev/null
printf 'PASS: action metadata pins the fan-out knobs against the caller environment\n'
