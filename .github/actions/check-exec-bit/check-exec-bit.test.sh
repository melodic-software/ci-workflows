#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
unset PATHS
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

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
    env PATHS="${PATHS:-.}" bash "$action_dir/check-exec-bit.sh" 2>&1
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
  git -C "$repo" -c core.autocrlf=false checkout -q -b main
}

commit_all() {
  local repo="$1"
  git -C "$repo" add -A
  git -C "$repo" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm 'test'
}

run_stated_command() {
  local repo="$1" stated_command="${CASE_OUTPUT#*'Fix: run "'}"
  stated_command="${stated_command%%'", then commit'*}"
  stated_command="${stated_command//'%0A'/$'\n'}"
  if ! (cd "$repo" && bash -c "${stated_command//'%25'/%}"); then
    printf 'FAIL: the stated command failed: %s\n' "$stated_command" >&2
    failures=$((failures + 1))
  fi
}

good="$temporary_directory/good"
init_repo "$good"
printf '#!/usr/bin/env bash\necho ok\n' >"$good/tool.sh"
chmod +x "$good/tool.sh"
commit_all "$good"
run_case '100755 shebang is clean' 0 "$good"
expect_contains 'success message on a clean tree' 'All shebang files are mode 100755 in the index.'

bad="$temporary_directory/bad"
init_repo "$bad"
printf '#!/usr/bin/env bash\necho bad\n' >"$bad/tool.sh"
commit_all "$bad"
run_case '100644 shebang fails' 1 "$bad"
expect_contains 'exact error annotation' '::error file=tool.sh::tool.sh has a shebang but git index mode is 100644. Fix: run "chmod +x -- '\''tool.sh'\'' && git update-index --chmod=+x -- '\''tool.sh'\''", then commit. If nothing runs this file directly, remove the shebang instead; in a shell file, replace it with '\''# shellcheck shell=<shell>'\'' so that ShellCheck still reads the file. Not a fix: removing the shebang of a script that is run, turning off checks.runChecks.execBit or narrowing the paths input.'
run_stated_command "$bad"
commit_all "$bad"
run_case 'the stated command clears the finding after git add and a commit' 0 "$bad"

quoted="$temporary_directory/quoted"
init_repo "$quoted"
check_unusual_name() {
  local script="$1" annotation="$2"
  printf '#!/usr/bin/env bash\necho quoted\n' >"$quoted/$script"
  commit_all "$quoted"
  run_case "100644 shebang fails for the name ${script@Q}" 1 "$quoted"
  expect_contains "the annotation escapes the name ${script@Q}" "$annotation has a shebang"
  run_stated_command "$quoted"
  commit_all "$quoted"
  run_case "the stated command clears the finding for the name ${script@Q}" 0 "$quoted"
}
check_unusual_name $'it\'s $(touch ran) $HOME "me", 100%25:.sh' \
  $'::error file=it\'s $(touch ran) $HOME "me"%2C 100%2525%3A.sh::it\'s $(touch ran) $HOME "me", 100%2525:.sh'
check_unusual_name $'two\nlines.sh' '::error file=two%0Alines.sh::two%0Alines.sh'
if [[ -e "$quoted/ran" ]]; then
  printf 'FAIL: the stated command ran a command from the file name\n' >&2
  failures=$((failures + 1))
fi

docs="$temporary_directory/docs"
init_repo "$docs"
cat >"$docs/readme.md" <<'MARKDOWN'
# Title

```bash
#!/usr/bin/env bash
echo hi
```
MARKDOWN
commit_all "$docs"
run_case 'later-line #! in 100644 markdown is clean' 0 "$docs"
expect_contains 'docs with a fenced shebang pass' 'All shebang files are mode 100755 in the index.'

space="$temporary_directory/space"
init_repo "$space"
mkdir -p -- "$space/bin dir"
printf '#!/usr/bin/env bash\necho space\n' >"$space/bin dir/run me.sh"
commit_all "$space"
run_case '100644 shebang whose path contains a space fails' 1 "$space"
expect_contains 'space path in the annotation' '::error file=bin dir/run me.sh::bin dir/run me.sh has a shebang but git index mode is 100644'
PATHS=$'bin dir/run me.sh\n' run_case 'newline-separated PATHS fails a 100644 shebang whose path contains a space' 1 "$space"
expect_contains 'newline PATHS keeps the space path whole' '::error file=bin dir/run me.sh::'

space_ok="$temporary_directory/space-ok"
init_repo "$space_ok"
mkdir -p -- "$space_ok/bin dir"
printf '#!/usr/bin/env bash\necho space\n' >"$space_ok/bin dir/run me.sh"
chmod +x "$space_ok/bin dir/run me.sh"
commit_all "$space_ok"
PATHS=$'bin dir/run me.sh\n' run_case 'newline-separated PATHS passes a 100755 shebang whose path contains a space' 0 "$space_ok"
expect_contains 'newline PATHS clean scan' 'All shebang files are mode 100755 in the index.'

scoped="$temporary_directory/scoped"
init_repo "$scoped"
mkdir -p -- "$scoped/keep" "$scoped/skip"
printf '#!/usr/bin/env bash\necho keep\n' >"$scoped/keep/ok.sh"
chmod +x "$scoped/keep/ok.sh"
printf '#!/usr/bin/env bash\necho skip\n' >"$scoped/skip/bad.sh"
commit_all "$scoped"
PATHS='keep' run_case 'PATHS excludes an out-of-scope 100644 shebang' 0 "$scoped"
expect_contains 'scoped scan is clean' 'All shebang files are mode 100755 in the index.'
PATHS='skip' run_case 'PATHS still fails an in-scope 100644 shebang' 1 "$scoped"
expect_contains 'scoped scan reports skip/bad.sh' '::error file=skip/bad.sh::'

empty="$temporary_directory/empty"
init_repo "$empty"
printf 'plain text\n' >"$empty/notes.txt"
commit_all "$empty"
run_case 'no shebang files is clean' 0 "$empty"
expect_contains 'empty shebang set prints success' 'All shebang files are mode 100755 in the index.'

mixed="$temporary_directory/mixed"
init_repo "$mixed"
printf '#!/usr/bin/env bash\necho good\n' >"$mixed/good.sh"
chmod +x "$mixed/good.sh"
printf '#!/usr/bin/env bash\necho bad\n' >"$mixed/bad.sh"
cat >"$mixed/notes.md" <<'MARKDOWN'
# not a script

```
#!/usr/bin/env bash
```
MARKDOWN
commit_all "$mixed"
run_case 'mixed tree fails only the 100644 shebang' 1 "$mixed"
expect_contains 'mixed reports bad.sh' '::error file=bad.sh::bad.sh has a shebang but git index mode is 100644'
expect_not_contains 'mixed does not report good.sh' 'file=good.sh'
expect_not_contains 'mixed does not report the fenced markdown' 'file=notes.md'

shims="$temporary_directory/shims"
mkdir -p -- "$shims"
cat >"$shims/git" <<SH
#!/usr/bin/env bash
if [[ " \$* " == *" \$FAILING_COMMAND "* ]]; then
  echo 'simulated failure' >&2
  exit 128
fi
exec "$(command -v git)" "\$@"
SH
chmod +x "$shims/git"
for scan in 'grep candidate' 'ls-files mode'; do
  command="${scan% *}"
  FAILING_COMMAND="$command" PATH="$shims:$PATH" run_case "a failed git $command refuses the tree" 1 "$good"
  expect_contains "the git $command failure and its stderr are shown" "::error::git $command failed (exit 128) — refusing to pass the exec-bit gate without a full ${scan#* } scan. Fix: correct the git error shown below, then run the check again. Not a fix: turning off checks.runChecks.execBit or narrowing the paths input.
::group::git $command stderr
simulated failure
::endgroup::"
done

if [[ "$failures" -ne 0 ]]; then
  printf 'FAIL: %s exec-bit test(s) failed\n' "$failures" >&2
  exit 1
fi
echo 'All exec-bit tests passed.'
