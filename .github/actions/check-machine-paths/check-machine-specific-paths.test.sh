#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
driver="$here/check-machine-specific-paths.sh"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
STANDARDS_DIR="${REAL_STANDARDS_ROOT:-$(STANDARDS_DIR='' RUNNER_TEMP="${RUNNER_TEMP:-$temporary_directory}" bash "$here/../download-standards/checkout.sh")}"
export STANDARDS_DIR

failures=0
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  failures=$((failures + 1))
}

init_repo() {
  local repo=$1
  mkdir -p -- "$repo"
  git -C "$repo" init -q
}

stage_all() {
  local repo=$1
  git -C "$repo" add -A
}

run_driver() {
  local repo=$1 extensions=${2-.}
  set +e
  SCAN_OUTPUT="$(
    cd "$repo"
    env EXTENSIONS="$extensions" bash "$driver" 2>&1
  )"
  SCAN_STATUS=$?
  set -e
}

scan_case() {
  local line=$1 relpath=$2 repo
  repo="$(mktemp -d "$temporary_directory/case.XXXXXX")"
  init_repo "$repo"
  mkdir -p -- "$repo/$(dirname -- "$relpath")"
  printf '%s\n' "$line" >"$repo/$relpath"
  stage_all "$repo"
  run_driver "$repo"
}

assert_caught() {
  local desc=$1 line=$2 relpath=${3:-notes.md}
  scan_case "$line" "$relpath"
  if [[ "$SCAN_STATUS" -ne 1 ]]; then
    fail "expected a machine-specific path [$desc] (status $SCAN_STATUS): $line"
    printf '%s\n' "$SCAN_OUTPUT" >&2
    return
  fi
  printf 'PASS: caught [%s]\n' "$desc"
}

assert_clean() {
  local desc=$1 line=$2 relpath=${3:-notes.md}
  scan_case "$line" "$relpath"
  if [[ "$SCAN_STATUS" -ne 0 ]]; then
    fail "expected a clean line [$desc] (status $SCAN_STATUS): $line"
    printf '%s\n' "$SCAN_OUTPUT" >&2
    return
  fi
  if [[ "$SCAN_OUTPUT" == *"Machine-specific path detected"* ]]; then
    fail "clean line still reported a path [$desc]: $line"
    printf '%s\n' "$SCAN_OUTPUT" >&2
    return
  fi
  printf 'PASS: clean [%s]\n' "$desc"
}

assert_caught 'Windows backslash user' 'C:\Users\Alice\project'
assert_caught 'Windows forward-slash user' 'C:/Users/alice/project'
assert_caught 'Windows escaped user' 'C:\\Users\\Alice\\project'
assert_caught 'Windows 8.3 short name' 'C:\Users\ALICE~1\AppData'
assert_caught 'macOS user' '/Users/alice'
assert_caught 'macOS user with child' '/Users/alice/project'
assert_caught 'Linux user' '/home/alice'
assert_caught 'Windows repo' 'D:\repos\acme\project'
assert_caught 'percent-digit user' 'C:\Users\build%2026\project'
assert_caught 'single-letter macOS user' '/Users/k'
assert_caught 'single-letter Windows repo' 'D:/repos/x'
assert_caught 'me Windows user' 'C:\Users\me'
assert_caught 'me Linux user' '/home/me'
assert_caught 'escaped Projects example' 'C:\\Projects\\example'
assert_caught 'escaped repos knowledge-corpus' 'D:\\repos\\knowledge-corpus'
assert_caught 'SharedStuff' '/Users/SharedStuff'
assert_caught 'Shared.foo stays a finding' '/Users/Shared.foo'
assert_caught 'Shared percent-digit stays a finding' '/Users/Shared%2026'
assert_caught 'Windows Shared is not exempt' 'C:\Users\Shared'
assert_caught 'Linux Shared is not exempt' '/home/Shared'
assert_caught 'ellipsis does not hide a macOS user' 'C:/Users/... and /Users/alice'
assert_caught 'under tests/' '/Users/alice' 'tests/sample.md'
assert_caught 'CHANGELOG.md' 'C:\Users\Alice\project' 'CHANGELOG.md'
assert_caught 'under evals/' '/home/alice' 'evals/sample.md'
assert_caught 'foo.test.sh' 'D:\repos\acme\project' 'foo.test.sh'
assert_caught 'non-Latin Windows user' 'C:/Users/用户/project'
assert_caught 'non-Latin Linux user' '/home/δοκιμή/project'
assert_caught 'non-Latin macOS user' '/Users/δοκιμή'

assert_clean 'Windows forward ellipsis' 'C:/Users/...'
assert_clean 'Windows backslash ellipsis' 'C:\Users\...'
assert_clean 'Windows repo ellipsis' 'D:\repos\...'
assert_clean 'unicode ellipsis' 'C:/Projects/…'
assert_clean 'punctuation-only child' 'C:/Users/...).'
assert_clean 'backtick Shared' '`/Users/Shared`'
assert_clean 'Shared sentence period' '/Users/Shared.'
assert_clean 'only ellipsis spans' 'C:/Users/... plus C:\Users\... plus D:\repos\...'

assert_caught 'unmarked Windows user' 'C:\Users\someone\project'
assert_caught 'unmarked macOS user' '/Users/someone/project'
assert_caught 'unmarked Linux user' '/home/someone/project'
assert_caught 'unmarked Windows repo' 'D:\repos\thing'
assert_caught 'unmarked JSON-escaped user' '"C:\\Users\\someone\\project"' 'fixture.json'
assert_caught 'unmarked JSON-escaped repo' '"D:\\repos\\thing"' 'fixture.json'
assert_caught 'unmarked 8.3 short name' 'C:\Users\SOMEON~1\AppData'
assert_caught 'marker text without the colon' 'C:\Users\someone\project # machine-path allow'
assert_clean 'marked Windows user' 'C:\Users\someone\project # machine-path:allow'
assert_clean 'marked macOS user' '/Users/someone/project <!-- machine-path:allow -->'
assert_clean 'marked Linux user' '/home/someone/project // machine-path:allow'
assert_clean 'marked Windows repo' 'D:\repos\thing # machine-path:allow'
assert_clean 'marked escaped repo' '"D:\\repos\\thing" # machine-path:allow'
assert_clean 'marked 8.3 short name' 'C:\Users\SOMEON~1\AppData # machine-path:allow'

marked="$temporary_directory/marked"
init_repo "$marked"
printf '%s\n' '/home/someone/project # machine-path:allow' '/home/someone/project' >"$marked/notes.md"
stage_all "$marked"
run_driver "$marked"
if [[ "$SCAN_STATUS" -ne 1 || "$SCAN_OUTPUT" != *"notes.md:2:/home/someone/project"* || "$SCAN_OUTPUT" == *"notes.md:1:"* ]]; then
  fail "the marker must suppress only its own line (status $SCAN_STATUS)"
  printf '%s\n' "$SCAN_OUTPUT" >&2
else
  printf 'PASS: marker suppresses only its own line\n'
fi

spoofed="$temporary_directory/spoofed"
init_repo "$spoofed"
mkdir -p -- "$spoofed/::error::spoof"
found_line="$(tail -n 1 -- "$marked/notes.md")"
printf '%s ##[error]z\r\n' "$found_line" >"$spoofed/::error::spoof/a.md"
stage_all "$spoofed"
run_driver "$spoofed"
if [[ "$SCAN_STATUS" -ne 1 || "$SCAN_OUTPUT" != *$'\n- ::error::spoof/a.md:1:'"$found_line"$' ##\\[error]z\n'* ]]; then
  fail "a listed line must not start a workflow command (status $SCAN_STATUS)"
  printf '%s\n' "$SCAN_OUTPUT" >&2
else
  printf 'PASS: a listed line cannot start a workflow command\n'
fi

mixed="$temporary_directory/mixed"
init_repo "$mixed"
printf '%s\n' 'C:/Users/... and C:/Users/alice/project' >"$mixed/notes.md"
stage_all "$mixed"
run_driver "$mixed"
if [[ "$SCAN_STATUS" -ne 1 || "$SCAN_OUTPUT" != *"C:/Users/... and C:/Users/alice/project"* ]]; then
  fail "a surviving span must report the original line (status $SCAN_STATUS)"
  printf '%s\n' "$SCAN_OUTPUT" >&2
else
  printf 'PASS: original line kept when any span survives\n'
fi

buried="$temporary_directory/buried"
init_repo "$buried"
{
  for ((buried_index = 0; buried_index < 25; buried_index++)); do
    printf '%s\n' 'C:/Users/...'
  done
  printf '%s\n' 'C:/Users/alice/project'
} >"$buried/notes.md"
stage_all "$buried"
run_driver "$buried"
if [[ "$SCAN_STATUS" -eq 0 || "$SCAN_OUTPUT" != *"C:/Users/alice/project"* || "$SCAN_OUTPUT" == *"C:/Users/..."* ]]; then
  fail "ellipsis lines before a real path must not hide it (status $SCAN_STATUS)"
  printf '%s\n' "$SCAN_OUTPUT" >&2
else
  printf 'PASS: real path survives a screen of ellipsis lines\n'
fi

for ((hits = 20; hits <= 21; hits++)); do
  cut="$temporary_directory/cut-$hits"
  init_repo "$cut"
  for ((line_number = 1; line_number <= hits; line_number++)); do
    tail -n 1 -- "$buried/notes.md"
  done >"$cut/notes.md"
  stage_all "$cut"
  run_driver "$cut"
  if [[ "$SCAN_STATUS" -ne 1 || "$SCAN_OUTPUT" != *'notes.md:20:'* || "$SCAN_OUTPUT" == *'notes.md:21:'* ]]; then
    fail "$hits hits must print the first 20 (status $SCAN_STATUS)"
  elif [[ "$hits" -gt 20 && "$SCAN_OUTPUT" != *$'\nshowing 20 of 21\n'* || "$hits" -le 20 && "$SCAN_OUTPUT" == *showing* ]]; then
    fail "$hits hits must say that the list is cut only when it is"
  else
    printf 'PASS: %d hits print the first 20\n' "$hits"
    continue
  fi
  printf '%s\n' "$SCAN_OUTPUT" >&2
done

fix_text="Fix: use a path relative to the repository, a variable such as \$HOME, or a placeholder such as <repo-root> or <user>. Not a fix: splitting or escaping the path to dodge the pattern, a machine-path:allow marker on a path that you can change, or excluding the file."
if [[ "$SCAN_OUTPUT" != *"$fix_text" ]]; then
  fail 'a finding must end with its fix'
  printf '%s\n' "$SCAN_OUTPUT" >&2
fi
assert_clean 'the fix with a relative path' 'docs/project'
assert_clean 'the fix with a variable' "\$HOME/project"
assert_clean 'the fix with a repository placeholder' '<repo-root>/project'
assert_clean 'the fix with a user placeholder' 'C:\Users\<user>\project'

both="$temporary_directory/both"
init_repo "$both"
printf '%s\n' 'C:/Users/alice/project' >"$both/real.md"
printf '%s\n' 'C:/Users/...' >"$both/placeholder.md"
stage_all "$both"
run_driver "$both"
if [[ "$SCAN_STATUS" -eq 0 ]]; then
  fail "repo with a real path and an ellipsis exited 0"
  printf '%s\n' "$SCAN_OUTPUT" >&2
elif [[ "$SCAN_OUTPUT" != *"C:/Users/alice/project"* || "$SCAN_OUTPUT" == *"C:/Users/..."* ]]; then
  fail "repo printed something other than the real path"
  printf '%s\n' "$SCAN_OUTPUT" >&2
else
  printf 'PASS: mixed repo prints only the real path (status %s)\n' "$SCAN_STATUS"
fi

only="$temporary_directory/only"
init_repo "$only"
printf '%s\n' 'C:/Users/...' >"$only/placeholder.md"
stage_all "$only"
run_driver "$only"
if [[ "$SCAN_STATUS" -eq 0 ]]; then
  printf 'PASS: ellipsis-only repo exits 0\n'
else
  fail "ellipsis-only repo exited $SCAN_STATUS"
  printf '%s\n' "$SCAN_OUTPUT" >&2
fi

fail_closed="$(
  # shellcheck source=check-machine-specific-paths.sh
  source "$here/check-machine-specific-paths.sh"
  filter_machine_path_hits "${HPP_WIN_USER_BODY:?}" <<<"notes.md:1:nothing to see here"
)"
if [[ "$fail_closed" == "notes.md:1:nothing to see here" ]]; then
  printf 'PASS: extractor miss fails closed\n'
else
  fail "span extractor returning nothing must stay a finding: ${fail_closed:-<empty>}"
fi

default_extensions="$(awk '/^  extensions:/ {f=1} f && /default: >-/ {d=1; next} d && /^  exclude:/ {exit} d {gsub(/^ +/, ""); printf "%s ", $0}' "$here/action.yml")"
tmpl_repo="$(mktemp -d "$temporary_directory/tmpl.XXXXXX")"
init_repo "$tmpl_repo"
printf '%s\n' 'windowsHome = {{ promptStringOnce . "windowsHome" "Windows home" "C:/Us''ers/Alice" | quote }}' >"$tmpl_repo/.chezmoi.toml.tmpl"
stage_all "$tmpl_repo"
run_driver "$tmpl_repo" "$default_extensions"
if [[ "$SCAN_STATUS" -eq 1 ]]; then
  printf 'PASS: default extensions scan a .toml.tmpl\n'
else
  fail "default extensions must scan *.toml.tmpl (status $SCAN_STATUS, extensions: ${default_extensions:-<empty>})"
  printf '%s\n' "$SCAN_OUTPUT" >&2
fi

if [[ "$failures" -gt 0 ]]; then
  printf '%d assertion(s) failed.\n' "$failures" >&2
  exit 1
fi
echo 'machine-specific path span filter matches the driver contract.'
