#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
caller="$temporary_directory/caller"
fake_bin="$temporary_directory/bin"
mkdir -p -- "$caller" "$fake_bin"

cat >"$fake_bin/typos" <<'FAKE'
#!/usr/bin/env bash
{ printf '%s\x1f' "$@"; printf '\n'; } >>"$CAPTURE"
pwd >"$CAPTURE.cwd"
FAKE
chmod +x "$fake_bin/typos"
capture="$temporary_directory/args"

standards="$temporary_directory/standards"
git -c init.defaultBranch=main init -q "$standards"
git -C "$standards" config uploadpack.allowAnySHA1InWant true
printf '[default]\nlocale = "en-us"\n' >"$standards/_typos.toml"
git -C "$standards" add _typos.toml
git -C "$standards" -c user.name=t -c user.email=t@example.invalid commit -qm standards
standards_sha="$(git -C "$standards" rev-parse HEAD)"
export STANDARDS_REF=main STANDARDS_URL="file://$standards" RUNNER_TEMP="$temporary_directory/runner-temp" GITHUB_STEP_SUMMARY=''
mkdir -p -- "$RUNNER_TEMP"
standards_copy="$RUNNER_TEMP/ci-workflows-standards/$standards_sha/_typos.toml"

failures=0
fail() {
  printf 'FAIL: %s\n' "$1"
  failures=$((failures + 1))
}

run() {
  rc=0
  rm -f -- "$capture"
  out="$(cd "$caller" && PATH="$fake_bin:$PATH" CAPTURE="$capture" CONFIG="$1" \
    ANNOTATIONS="${2:-false}" PATHS="${3:-.}" bash "$action_directory/run.sh" 2>&1)" || rc=$?
}

config_arguments() {
  local line
  local -a args
  while IFS= read -r line; do
    IFS=$'\x1f' read -r -a args <<<"$line"
    for i in "${!args[@]}"; do
      [[ ${args[i]} != --config ]] || printf '%s\n' "${args[i + 1]}"
    done
  done <"$capture"
}

run _typos.toml true
[[ "$rc" -eq 0 ]] || fail "default: exit $rc ($out)"
used="$(config_arguments)"
[[ "$used" == "$standards_copy"$'\n'"$standards_copy" ]] || fail "default: typos got --config $used"
[[ "$out" == *"config $standards_copy"* ]] || fail "default: the log does not name the config used"

printf '[files]\nextend-exclude = ["fixtures/"]\n' >"$caller/_typos.toml"
run _typos.toml true
[[ "$rc" -eq 0 ]] || fail "extension: exit $rc ($out)"
used="$(config_arguments)"
[[ "$used" == "$standards_copy"$'\n'"$standards_copy" ]] || fail "extension: typos got --config $used"
! grep -qF -- '--isolated' "$capture" || fail "extension: typos was told to ignore the caller's config"
[[ "$(cat -- "$capture.cwd")" == "$(cd "$caller" && pwd)" ]] || fail "extension: typos did not run in the caller's root"
rm -- "$caller/_typos.toml"

mkdir -p -- "$caller/docs"
printf '[default]\n' >"$caller/docs/custom.toml"
run docs/custom.toml
[[ "$rc" -eq 0 ]] || fail "complete override: exit $rc ($out)"
used="$(config_arguments)"
[[ "$used" == docs/custom.toml ]] || fail "complete override: typos got --config $used"
rm -r -- "$caller/docs"

run docs/_typos.toml
[[ "$rc" -eq 2 ]] || fail "missing custom config: exit $rc, want 2"
[[ ! -f "$capture" ]] || fail "missing custom config: typos ran"
[[ "$out" == *"::error::config file not found: docs/_typos.toml. Fix: "*"Not a fix: "* ]] ||
  fail "missing custom config: unexpected message ($out)"

run_paths() {
  run _typos.toml false "$1"
  scanned="$(sed -E $'s/^--config\x1f[^\x1f]*\x1f//; s/\x1f$//; s/\x1f/ /g' "$capture" 2>/dev/null || true)"
}

run_paths '. .changes'
[[ "$rc" -eq 0 && "$scanned" == . ]] || fail "absent hidden folder: exit $rc, typos read '$scanned' ($out)"
[[ "$out" == *"::notice::typos: '.changes' does not exist in this checkout"* ]] ||
  fail "absent hidden folder: the log does not name it ($out)"

mkdir -p -- "$caller/guide" "$caller/.changes"
run_paths 'docs guide'
[[ "$rc" -eq 0 && "$scanned" == guide ]] || fail "renamed folder: exit $rc, typos read '$scanned' ($out)"

run_paths '. .changes'
[[ "$rc" -eq 0 && "$scanned" == '. .changes' ]] || fail "present folder: exit $rc, typos read '$scanned' ($out)"
[[ "$out" != *'::notice::'* ]] || fail "present folder: unexpected notice ($out)"
rm -r -- "$caller/guide" "$caller/.changes"

run_paths 'docs guide'
[[ "$rc" -eq 2 ]] || fail "no path left: exit $rc, want 2"
[[ "$out" == *"::error::typos: none of its paths (docs guide) exists"*'Fix: '*'Not a fix: '* ]] ||
  fail "no path left: unexpected message ($out)"
[[ ! -f "$capture" ]] || fail "no path left: typos ran"

run_paths 'docs guide .'
[[ "$rc" -eq 0 && "$scanned" == . ]] || fail "no path left, stated fix: exit $rc, typos read '$scanned' ($out)"

git -C "$standards" rm -q _typos.toml
git -C "$standards" -c user.name=t -c user.email=t@example.invalid commit -qm 'drop _typos.toml'
STANDARDS_REF="$(git -C "$standards" rev-parse HEAD)" run _typos.toml
[[ "$rc" -eq 2 ]] || fail "missing standards config: exit $rc, want 2"
[[ "$out" == *"has no _typos.toml"* ]] || fail "missing standards config: unexpected message ($out)"
[[ ! -f "$capture" ]] || fail "missing standards config: typos ran"

grep -qF "STANDARDS_REF: main" "$action_directory/action.yml" ||
  fail "action.yml does not default STANDARDS_REF to main"
grep -qF "OPTIONS_JSON: \${{ inputs.options-json }}" "$action_directory/action.yml" ||
  fail "action.yml does not forward options-json"
grep -qF "run: bash \"\$GITHUB_ACTION_PATH/run.sh\"" "$action_directory/action.yml" ||
  fail "action.yml does not run the tested runner"

if [[ "$failures" -ne 0 ]]; then
  printf '%s failure(s)\n' "$failures"
  exit 1
fi
echo "typos run.sh: all checks passed"
