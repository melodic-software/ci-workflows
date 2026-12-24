#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

# shellcheck source=../_shared/lint-runner-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/../_shared/lint-runner-test-helpers.sh"
# shellcheck source=../_shared/shell-files.fixture.sh
source "$action_directory/../_shared/shell-files.fixture.sh"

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
[[ ! -e "${XDG_CONFIG_HOME:-$HOME/.config}/editorconfig.ini" ]] || exit 99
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

set_runner_defaults \
  EXTRA_EXCLUDE_CODES='' \
  FILES='' \
  FILES_FROM='' \
  RCFILE=.shellcheckrc \
  SEVERITY='' \
  SHELLCHECK_BATCH_SIZE=40 \
  SHELLCHECK_JOBS=4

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

run_without_tool 0 'No shell scripts to check.' PATHS=empty EXTRA_GLOBS=does-not-match
assert_unmatched_globs_warned shellcheck "$ACTION_OUTPUT" does-not-match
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
assert_unmatched_globs_warned shellcheck "$ACTION_OUTPUT" gone-100%25 raw/untracked.sh

run_action 0 FILES=script.sh EXTRA_GLOBS='dot_bash*'
assert_unmatched_globs_warned shellcheck "$ACTION_OUTPUT"

run_action 0 FIND_ONLY=true GITHUB_OUTPUT="$find_output" PATHS=empty EXTRA_GLOBS=gone
assert_unmatched_globs_warned shellcheck "$ACTION_OUTPUT" gone
run_action 0 FIND_ONLY=false EXTRA_GLOBS=gone
assert_unmatched_globs_warned shellcheck "$ACTION_OUTPUT"
printf 'PASS: the search warns, so the check after it does not repeat the warning\n'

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

run_without_tool 2 'extra-exclude-codes requires at least one extra-globs entry' \
  EXTRA_EXCLUDE_CODES=SC1090,SC1091
printf 'PASS: orphaned extra suppressions fail closed\n'

run_without_tool 2 'must be comma-separated SC codes' \
  EXTRA_GLOBS=dot_bashrc EXTRA_EXCLUDE_CODES='SC1090, SC1091'
printf 'PASS: malformed suppression list fails closed\n'

run_without_tool 2 "shellcheck: git could not read an 'extra-globs' entry" EXTRA_GLOBS=':(attr'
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

run_without_tool 0 '::notice::shellcheck: files listed 2 path(s); none of them is an existing shell script.' \
  FILES=$'docs/README.md\nmissing/gone.sh'
printf 'PASS: a list that keeps nothing prints a notice and exits 0\n'

run_without_tool 0 '::notice::shellcheck: files listed 3 path(s); none of them is an existing shell script.' \
  FILES='*.sh $(touch PWNED).sh'
[[ ! -e "$repository/PWNED" ]]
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

run_without_tool 2 'must be positive integers' SHELLCHECK_JOBS=0
printf 'PASS: a non-positive fan-out knob fails closed before ShellCheck\n'

for hostile in auto -1 '4 4' ' ' 04x 1e3; do
  run_without_tool 2 'must be positive integers' SHELLCHECK_JOBS="$hostile"
  run_without_tool 2 'must be positive integers' SHELLCHECK_BATCH_SIZE="$hostile"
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
if [[ "$ACTION_OUTPUT" == *"$temporary_directory/missing"* ]]; then
  printf 'FAIL: a missing cpu.max prints an error line\n%s\n' "$ACTION_OUTPUT" >&2
  exit 1
fi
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
run_without_tool 0 '::notice::shellcheck: files listed 2 path(s); none of them is an existing shell script.' \
  FILES_FROM="$non_shell_from"
printf 'PASS: files-from with no surviving shell scripts prints a notice and exits 0\n'

run_without_tool 2 'files and files-from cannot both be set' FILES=script.sh FILES_FROM="$files_from_list"
printf 'PASS: setting both files and files-from fails closed\n'

run_without_tool 2 'files-from file not found or not readable' \
  FILES_FROM="$temporary_directory/does-not-exist.txt"
printf 'PASS: missing files-from fails closed\n'

run_without_tool 2 'files-from file not found or not readable' FILES_FROM="$repository/empty"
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

refuses_editorconfig() {
  local editorconfig="$1" content="$2" line="$3"
  shift 3
  printf '%b' "$content" >"$repository/$editorconfig"
  run_without_tool 2 "::error::shellcheck: $editorconfig:$line can change the ShellCheck rules" "$@"
  rm -f -- "$repository/$editorconfig"
}

for content in \
  '[*.sh]\nindent_size = 2\n# shellcheck.disable = SC2086\n' \
  'root = true\r\n[*]\r\n' \
  '; root =\n\tRoot=FALSE\n' \
  '\xef\xbb\xbfroot = true\n' \
  '[*]\r\nroot = x\r\n' \
  '# \xc0 la carte, \xc3\xa9 \xe0\xa0\x80 \xf0\x9f\x98\x80\n'; do
  printf '%b' "$content" >"$repository/.editorconfig"
  run_action 0 FILES=script.sh
  load_args 1
  assert_contains 'an .editorconfig without rule settings changes nothing' script.sh "${captured_args[@]}"
done
rm -f -- "$repository/.editorconfig"

refuses_editorconfig .editorconfig '[*.sh]\n\t shellcheck.disable = SC2086\n' 2 FILES=script.sh
refuses_editorconfig .editorconfig '[*]\nshellcheck.disable=all\n' 2 FILES=nested/tool.bash
refuses_editorconfig nested/.editorconfig '[*]\nshellcheck.disable=all\n' 2 FILES=nested/tool.bash
refuses_editorconfig .editorconfig '[*]\nshellcheck.disable=all\n' 2 PATHS=empty EXTRA_GLOBS=dot_bashrc
for root in 'root =' '\tROOT = yes\r' 'root = true # top' '\v\xc2\xa0root=1'; do
  refuses_editorconfig .editorconfig "\n$root\n[*]\n" 2 FILES=script.sh
done
refuses_editorconfig .editorconfig '\xef\xbb\xbf\nroot = x\n' 2 FILES=script.sh
for overlong in '\xc1\xb3hellcheck.disable=all' '# \xc0\x8ashellcheck.disable=all' \
  '\xe0\x81\xb3hellcheck.disable=all' '\xf0\x80\x81\xb3hellcheck.disable=all'; do
  refuses_editorconfig .editorconfig "[*]\n$overlong\n" 2 FILES=script.sh
done
ln -s -- "$repository/nested" "$temporary_directory/link"
refuses_editorconfig nested/.editorconfig '[*]\nshellcheck.disable=all\n' 2 FILES="$temporary_directory/link/tool.bash"
printf '[*]\nshellcheck.disable=all\n' >"$temporary_directory/.editorconfig"
run_without_tool 2 "::error::shellcheck: $(cd -- "$temporary_directory" && pwd -P)/.editorconfig:2 can change" FILES=script.sh
printf 'root = false\n' >"$repository/.editorconfig"
run_without_tool 2 "$(cd -- "$temporary_directory" && pwd -P)/.editorconfig:2 can change" FILES=script.sh
printf 'Root = TRUE\r\n' >"$repository/.editorconfig"
run_action 0 FILES=script.sh
printf 'PASS: an .editorconfig above one with root = true has no effect\n'
rm -f -- "$temporary_directory/.editorconfig" "$temporary_directory/link"

printf '[*]\nshellcheck.disable=all\n' >"$repository/.editorconfig"
for content in '[*]\nroot = true\n' '\xc2\xa0[*]\nroot = true\n' '\xef\xbb\xbfroot = true\n'; do
  printf '%b' "$content" >"$repository/nested/.editorconfig"
  run_without_tool 2 '::error::shellcheck: .editorconfig:2 can change the ShellCheck rules' FILES=nested/tool.bash
done
rm -f -- "$repository/.editorconfig" "$repository/nested/.editorconfig"

newline_folder="$repository/newline/folder"$'\n::warning::spoofed\n'
mkdir -p -- "$newline_folder"
cp -- "$repository/script.sh" "$newline_folder/script.sh"
printf '[*]\nshellcheck.disable=all\n' >"$newline_folder/.editorconfig"
run_without_tool 2 '::error::shellcheck: newline/folder%0A::warning::spoofed%0A/.editorconfig:2 can change' PATHS=newline
rm -rf -- "$repository/newline"
printf 'PASS: an .editorconfig that can change the ShellCheck rules is refused\n'

spoofed="$repository/raw/a"$'\n::error::spoofed.sh'
printf '#!/usr/bin/env bash\ntrue\n' >"$spoofed"
run_action 0 PATHS=raw
[[ "$ACTION_OUTPUT" == *"- raw/a\$'\n'::error::spoofed.sh"* && "$ACTION_OUTPUT" != *$'\n::error::spoofed.sh'* ]]
rm -f -- "$spoofed"
printf 'PASS: a listed file name cannot start a workflow command\n'

mkdir -- "$temporary_directory/config"
printf '[*]\nshellcheck.disable=all\n' >"$temporary_directory/config/editorconfig.ini"
run_action 0 FILES=script.sh XDG_CONFIG_HOME="$temporary_directory/config"
printf 'PASS: ShellCheck does not see the global editorconfig.ini\n'

printf '[*]\nshellcheck.disable=all\n' >"$repository/nested/.editorconfig"
run_action 0 FILES=script.sh
rm -f -- "$repository/nested/.editorconfig"
printf 'PASS: an .editorconfig beside other scripts does not stop the check\n'

run_without_tool 2 "shellcheck: find could not search an entry of 'paths'" PATHS=does-not-exist
printf 'PASS: failing path discovery exits non-zero\n'

grep -F "SHELLCHECK_BATCH_SIZE: '40'" "$action_directory/action.yml" >/dev/null
grep -F "SHELLCHECK_JOBS: ''" "$action_directory/action.yml" >/dev/null
grep -F "SHELLCHECK_CPU_MAX_FILE: ''" "$action_directory/action.yml" >/dev/null
printf 'PASS: action metadata pins the fan-out knobs against the caller environment\n'
