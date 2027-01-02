# shellcheck shell=bash
set -euo pipefail

check=.github/scripts/composite-run-shellcheck.sh
temp="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"

findings_at() {
  awk -v header="In $1 line $2:" '
    $0 == header { inside = 1; source = 1; next }
    inside && source { source = 0; next }
    inside && /^ *\^/ { print; next }
    inside { inside = 0 }
  ' "$3"
}

expect_findings() {
  if [[ "$(grep -cF "In $1 line " "$3")" -ne "$2" ]]; then
    echo "Expected exactly $2 finding(s) in $1." >&2
    exit 1
  fi
}

expect_check_failure() {
  local output="$1" message="$2"
  shift 2
  if bash "$check" "$@" >"$output" 2>&1; then
    echo "$message" >&2
    exit 1
  fi
  cat -- "$output"
}

broken="$temp/composite-run-shellcheck-broken.txt"
expect_check_failure "$broken" \
  'The intentionally broken composite run: block unexpectedly passed.' \
  fixtures/composite-action/bad/action.fixture.yml \
  fixtures/composite-action/uses-only/action.yml
grep -F 'SC2086' "$broken"
grep -F "ls \$PATHS" "$broken"
grep -F 'Fix: correct that code' "$broken"
if grep -F 'SC2296' "$broken"; then
  echo 'An inline GitHub expression reached ShellCheck unsubstituted.' >&2
  exit 1
fi
grep -F 'shell is pwsh, not bash/sh' "$broken"
grep -F 'visit fixtures/composite-action/uses-only/action.yml' "$broken"

mapping="$temp/composite-run-shellcheck-mapping.txt"
expect_check_failure "$mapping" \
  'A mapping-shaped runs.steps was unexpectedly accepted.' \
  fixtures/composite-action/mapping-steps/action.yml
grep -F 'runs.steps is not a sequence' "$mapping"

custom="$temp/composite-run-shellcheck-custom-shell.txt"
bash "$check" fixtures/composite-action/custom-shell/action.yml >"$custom" 2>&1
cat -- "$custom"
grep -F 'runs.steps[1] (shell: bash)' "$custom"
grep -F 'runs.steps[2] (shell: sh)' "$custom"
grep -F 'runs.steps[3]: shell is pwsh, not bash/sh' "$custom"
grep -F 'runs.steps[4] (shell: bash)' "$custom"
if [[ "$(grep -c '^check fixtures/composite-action/custom-shell/' "$custom")" -ne 4 ]]; then
  echo 'Expected exactly four checked blocks in the custom-shell fixture.' >&2
  exit 1
fi

spans="$temp/composite-run-shellcheck-expression-spans.txt"
expect_check_failure "$spans" \
  'The expression-spans fixture unexpectedly passed.' \
  fixtures/composite-action/expression-spans/action.fixture.yml

spanning=fixtures/composite-action/expression-spans/action.fixture.yml.step-0.bash
expect_findings "$spanning" 1 "$spans"
findings_at "$spanning" 6 "$spans" | grep -F 'SC2086'

literal=fixtures/composite-action/expression-spans/action.fixture.yml.step-1.bash
expect_findings "$literal" 1 "$spans"
findings_at "$literal" 7 "$spans" | grep -F 'SC2086'
if grep -E 'SC107[23]' "$spans"; then
  echo 'A truncated expression span left ShellCheck unable to parse the block.' >&2
  exit 1
fi

unterminated="$temp/composite-run-shellcheck-unterminated.txt"
expect_check_failure "$unterminated" \
  'The unterminated-expression fixture unexpectedly passed.' \
  fixtures/composite-action/unterminated-expression/action.fixture.yml

swallowed=fixtures/composite-action/unterminated-expression/action.fixture.yml.step-0.bash
expect_findings "$swallowed" 1 "$unterminated"
findings_at "$swallowed" 7 "$unterminated" | grep -F 'SC2086'

intact=fixtures/composite-action/unterminated-expression/action.fixture.yml.step-1.bash
findings_at "$intact" 4 "$unterminated" | grep -F 'SC1073'

stubs="$(mktemp -d "$temp/composite-run-shellcheck-stubs.XXXXXXXX")"
printf '#!/usr/bin/env bash\nkill -KILL "%s"\n' "\$PPID" >"$stubs/shellcheck"
chmod +x "$stubs/shellcheck"
killed="$temp/composite-run-shellcheck-killed.txt"
PATH="$stubs:$PATH" expect_check_failure "$killed" \
  'A batch whose worker was killed unexpectedly passed.' \
  fixtures/composite-action/expression-spans/action.fixture.yml
rm -rf -- "$stubs"
grep -F 'finished without reporting a status' "$killed"

outside="$temp/composite-run-shellcheck-outside.txt"
for bad in "$PWD/fixtures/composite-action/bad/action.fixture.yml" ../action.yml; do
  expect_check_failure "$outside" \
    "A path that is not repo-relative was unexpectedly accepted: $bad" "$bad"
  grep -F 'must be a repo-relative path' "$outside"
done

covered="$temp/composite-run-shellcheck-covered.txt"
bash "$check" >"$covered" 2>&1
actions="$(git ls-files -- '.github/actions/*/action.yml')"
while IFS= read -r action; do
  if ! grep -Fq "visit $action" "$covered"; then
    echo "Discovery never reached $action." >&2
    exit 1
  fi
done <<<"$actions"

empty="$temp/composite-run-shellcheck-empty.txt"
expect_check_failure "$empty" \
  'A file set containing no composite run: block unexpectedly passed.' \
  .github/workflows/pr-require-checks.yml
grep -F 'no bash/sh run: block was extracted' "$empty"

unlisted="$temp/composite-run-shellcheck-unlisted.txt"
GIT_DIR="$temp/composite-run-shellcheck-no-repository" expect_check_failure "$unlisted" \
  'A failed listing of the action files unexpectedly passed.'
grep -F 'git cannot list the action files' "$unlisted"

expect_nothing_to_check() {
  local repository="$1" reason="$2" output
  output="$(cd -- "$repository" && bash "$OLDPWD/$check")"
  grep -F "$reason" <<<"$output"
}

consumer="$(mktemp -d "$temp/composite-run-shellcheck-consumer.XXXXXXXX")"
git -C "$consumer" init -q
expect_nothing_to_check "$consumer" 'git tracks no action.yml or action.yaml'
mkdir -p "$consumer/.github/actions/uses-only"
cp fixtures/composite-action/uses-only/action.yml "$consumer/.github/actions/uses-only/"
git -C "$consumer" add .
expect_nothing_to_check "$consumer" 'no run: step of the actions named above'
mkdir -p "$consumer/actions/outside"
outside_finding="$temp/composite-run-shellcheck-outside-finding.txt"
for shell in bash '/usr/bin/env bash {0}' 'env -S sh -e {0}'; do
  printf 'runs:\n  using: composite\n  steps:\n    - shell: %s\n      run: ls %s\n' "$shell" "\$FOO" >"$consumer/actions/outside/action.yml"
  git -C "$consumer" add .
  if (cd -- "$consumer" && bash "$OLDPWD/$check") >"$outside_finding" 2>&1; then
    echo "An unquoted variable in actions/outside/action.yml with shell '$shell' unexpectedly passed." >&2
    exit 1
  fi
  grep -F 'In actions/outside/action.yml.step-0.' "$outside_finding"
  grep -F 'SC2086' "$outside_finding"
done

folder=$'actions/t\n::error title=spoofed::spoofed'
listed="actions/t\$'\\n'::error title=spoofed::spoofed/action.yml"
rm -rf -- "$consumer/actions"
mkdir -p "$consumer/$folder"
spoofed="$temp/composite-run-shellcheck-spoofed.txt"
printf 'runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: "true"\n    - shell: "pwsh ##[error]x"\n      run: "true"\n' >"$consumer/$folder/action.yml"
git -C "$consumer" add -A
(cd -- "$consumer" && bash "$OLDPWD/$check") >"$spoofed" 2>&1
grep -Fx "visit $listed" "$spoofed"
grep -Fx "check $listed runs.steps[0] (shell: bash)" "$spoofed"
grep -Fx "skip $listed runs.steps[1]: shell is pwsh ##\[error]x, not bash/sh" "$spoofed"
printf 'runs:\n  using: composite\n  steps:\n    - run: "true"\n' >"$consumer/$folder/action.yml"
if (cd -- "$consumer" && bash "$OLDPWD/$check") >"$spoofed" 2>&1; then
  echo 'A run: block without shell: unexpectedly passed.' >&2
  exit 1
fi
grep -F '::error file=actions/t%0A%3A%3Aerror title=spoofed%3A%3Aspoofed/action.yml::' "$spoofed"
if grep '^::error title=spoofed' "$spoofed"; then
  echo 'A folder name with a newline started a workflow command.' >&2
  exit 1
fi
rm -rf -- "$consumer"
