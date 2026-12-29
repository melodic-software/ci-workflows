#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
STANDARDS_DIR="${REAL_STANDARDS_ROOT:-$(STANDARDS_DIR='' RUNNER_TEMP="${RUNNER_TEMP:-$temporary_directory}" bash "$action_dir/../download-standards/checkout.sh")}"
export STANDARDS_DIR
organization_patterns="$STANDARDS_DIR/components/comment-hygiene/comment-hygiene-patterns.sh"

failures=0
run_case() {
  local name="$1" expected="$2" repo="$3" patterns="$4"
  local status
  set +e
  CASE_STDOUT="$(
    cd "$repo"
    env PATTERNS_FILE="$patterns" EXTENSIONS='*.sh' timeout 60 bash "$action_dir/scan-tree.sh" 2>"$temporary_directory/stderr"
  )"
  status=$?
  set -e
  CASE_STDERR="$(<"$temporary_directory/stderr")"
  if [[ "$status" != "$expected" ]]; then
    printf 'FAIL: %s: expected status %s, got %s\nstdout:\n%s\nstderr:\n%s\n' \
      "$name" "$expected" "$status" "$CASE_STDOUT" "$CASE_STDERR" >&2
    failures=$((failures + 1))
    return 0
  fi
  printf 'PASS: %s (status %s)\n' "$name" "$expected"
}

expect_stdout() {
  local name="$1" needle="$2"
  if [[ "$CASE_STDOUT" != *"$needle"* ]]; then
    printf 'FAIL: %s: stdout did not contain %q\n%s\n' "$name" "$needle" "$CASE_STDOUT" >&2
    failures=$((failures + 1))
    return 0
  fi
  printf 'PASS: %s\n' "$name"
}

expect_stderr() {
  local name="$1" needle="$2"
  if [[ "$CASE_STDERR" != *"$needle"* ]]; then
    printf 'FAIL: %s: stderr did not contain %q\n%s\n' "$name" "$needle" "$CASE_STDERR" >&2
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

pwned_marker="$temporary_directory/pwned"
malicious_sh="$temporary_directory/malicious-patterns.sh"
cat >"$malicious_sh" <<SCANNER
# shellcheck shell=bash
touch "$pwned_marker"
chp::scan_text() {
  return 0
}
SCANNER

declarative_json="$temporary_directory/custom-patterns.json"
cat >"$declarative_json" <<JSON
{
  "stripPatterns": [
    { "regex": "(^|[^[:alnum:]_])TODO\\\\(([A-Za-z0-9_-]+/[A-Za-z0-9_.-]+)?#[0-9]+\\\\)", "caseSensitive": true }
  ],
  "rules": [
    { "kind": "warning-marker", "detail": "TODO", "regex": "(^|[^[:alnum:]_])TODO([^[:alnum:]_]|$)", "caseSensitive": false },
    { "kind": "custom-literal", "detail": "\$(touch $pwned_marker)", "regex": "TRIGGER_SHELL_LITERAL", "caseSensitive": true }
  ]
}
JSON

dirty="$temporary_directory/dirty"
init_repo "$dirty"
printf '# TODO leftover\necho ok\n' >"$dirty/app.sh"
commit_all "$dirty"

run_case 'arbitrary shell PATTERNS_FILE is refused without executing it' 2 "$dirty" "$malicious_sh"
expect_stderr 'shell patterns file is rejected' 'refusing'
if [[ -e "$pwned_marker" ]]; then
  printf 'FAIL: malicious PATTERNS_FILE was executed\n' >&2
  failures=$((failures + 1))
else
  printf 'PASS: malicious PATTERNS_FILE did not execute\n'
fi

run_case 'declarative JSON PATTERNS_FILE flags matching comment markers' 1 "$dirty" "$declarative_json"
expect_stdout 'declarative JSON emits rewritten path:lineno:kind:detail' 'app.sh:1:warning-marker:TODO'
expect_stderr 'declarative JSON counts the hit' 'comment-hygiene: 1 violation(s)'
expect_stderr 'declarative JSON names the policy that decides the fix' "$declarative_json accepts."
expect_stderr 'declarative JSON says what is not a fix' 'Not a fix: '

literal_repo="$temporary_directory/literal"
init_repo "$literal_repo"
printf '# TODO TRIGGER_SHELL_LITERAL\n' >"$literal_repo/app.sh"
commit_all "$literal_repo"
run_case 'declarative JSON never evaluates shell metacharacters' 1 "$literal_repo" "$declarative_json"
if [[ -e "$pwned_marker" ]]; then
  printf 'FAIL: shell metacharacters in JSON patterns executed\n' >&2
  failures=$((failures + 1))
else
  printf 'PASS: declarative JSON did not execute shell metacharacters\n'
fi

run_case 'organization policy flags TODO' 1 "$dirty" "$organization_patterns"
expect_stdout 'organization policy emits rewritten path:lineno:kind:detail' 'app.sh:1:warning-marker:TODO'
expect_stderr 'organization policy counts the hit' 'comment-hygiene: 1 violation(s)'
expect_stderr 'organization policy says how to fix a marker' 'Fix for warning-marker: '
expect_stderr 'organization policy says how to fix a reference' 'Fix for tracker-ref: '
expect_stderr 'organization policy says what is not a fix' 'Not a fix: '

fixme="$temporary_directory/fixme"
init_repo "$fixme"
printf '# FIXME(#12): use the shared parser\necho ok\n' >"$fixme/app.sh"
commit_all "$fixme"
run_case 'a FIXME that names its issue is still flagged' 1 "$fixme" ''
expect_stderr 'the fix says what replaces a FIXME' 'replace the marker, also a FIXME, HACK or XXX, with TODO(#12)'

followed="$temporary_directory/followed"
init_repo "$followed"
printf '# TODO(#12): use the shared parser\necho ok\n' >"$followed/app.sh"
commit_all "$followed"
run_case 'a TODO that names its issue, as the fix says, passes' 0 "$followed" ''

run_case 'empty PATTERNS_FILE defaults to organization policy' 1 "$dirty" '   '
expect_stdout 'defaulted policy emits rewritten path:lineno:kind:detail' 'app.sh:1:warning-marker:TODO'
expect_stderr 'defaulted policy counts the hit' 'comment-hygiene: 1 violation(s)'

cased="$temporary_directory/cased"
init_repo "$cased"
printf '# todo lower\n# TODO(#12) tracked\ntodo_in_code=1\n# TODO(#12) and TODO later\n' >"$cased/app.sh"
commit_all "$cased"
run_case 'declarative JSON strips, ignores case per rule, and skips code lines' 1 "$cased" "$declarative_json"
if [[ "$CASE_STDOUT" == $'- app.sh:1:warning-marker:TODO\n- app.sh:4:warning-marker:TODO' ]]; then
  printf 'PASS: declarative JSON reports exactly the untracked markers\n'
else
  printf 'FAIL: declarative JSON reported:\n%s\n' "$CASE_STDOUT" >&2
  failures=$((failures + 1))
fi

colon="$temporary_directory/colon"
init_repo "$colon"
printf 'echo ok\n# TODO later\n' >"$colon/a:b.sh"
commit_all "$colon"
run_case 'a marker in a file whose name holds a colon is flagged' 1 "$colon" ''
expect_stdout 'the whole file name and its line are reported' 'a:b.sh:2:warning-marker:TODO'

newline="$temporary_directory/newline"
init_repo "$newline"
printf '# TODO later\n' >"$newline/a"$'\n::error::spoofed.sh'
commit_all "$newline"
run_case 'a marker in a file whose name holds a newline is flagged' 1 "$newline" ''
expect_stdout 'the file name cannot start a workflow command' "- a\$'\n'::error::spoofed.sh:1:warning-marker:TODO"

endless_json="$temporary_directory/endless-patterns.json"
cat >"$endless_json" <<'JSON'
{
  "stripPatterns": [{ "regex": "(TODO)" }, { "regex": "Z*" }],
  "rules": [{ "kind": "warning-marker", "detail": "TODO", "regex": "TODO" }]
}
JSON
run_case 'a strip pattern that keeps matching its own replacement ends' 1 "$dirty" "$endless_json"

bare_number_json="$temporary_directory/bare-number-patterns.json"
cat >"$bare_number_json" <<'JSON'
{
  "stripPatterns": [],
  "rules": [{ "kind": "issue-reference", "detail": "bare number", "regex": "#[0-9]+", "caseSensitive": true }]
}
JSON
bare_number="$temporary_directory/bare-number"
init_repo "$bare_number"
printf '# see #12 later\n' >"$bare_number/app.sh"
commit_all "$bare_number"
run_case 'the prefilter passes a bare number on to a caller rule' 1 "$bare_number" "$bare_number_json"
expect_stdout 'a caller rule reports the bare number' 'app.sh:1:issue-reference:bare number'

clean="$temporary_directory/clean"
init_repo "$clean"
printf '# nothing deferred\necho ok\n' >"$clean/app.sh"
commit_all "$clean"
run_case 'clean tree is clean' 0 "$clean" "$organization_patterns"
expect_stderr 'clean tree prints the success line' 'comment-hygiene: clean'

if [[ "$failures" -ne 0 ]]; then
  printf 'FAIL: %s scan-tree test(s) failed\n' "$failures" >&2
  exit 1
fi
echo 'All scan-tree tests passed.'
