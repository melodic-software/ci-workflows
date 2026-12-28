#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
caller="$temporary_directory/caller"
fake_bin="$temporary_directory/bin"
mkdir -p -- "$caller" "$fake_bin"

cat >"$fake_bin/npx" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$@" >"$CAPTURE"
pwd >"$CAPTURE.cwd"
rm -f -- "$CAPTURE.prefix"
for ((i = 1; i < $#; i++)); do
  next=$((i + 1))
  if [[ ${!i} == --prefix ]]; then
    { cd -- "${!next}" && pwd && ls -A; } >"$CAPTURE.prefix"
    break
  fi
done
printf 'ignore_scripts=%s\nuserconfig=%s\nglobalconfig=%s\n' \
  "${npm_config_ignore_scripts:-}" \
  "${npm_config_userconfig:-}" \
  "${npm_config_globalconfig:-}" >"$CAPTURE.env"
exit "${FAKE_STATUS:-0}"
FAKE
chmod +x "$fake_bin/npx"
capture="$temporary_directory/args"

standards="$temporary_directory/standards"
git -c init.defaultBranch=main init -q "$standards"
git -C "$standards" config uploadpack.allowAnySHA1InWant true
printf '{ "config": { "MD013": false } }\n' >"$standards/.markdownlint-cli2.jsonc"
printf '{ "devDependencies": { "markdownlint-cli2": "1.2.3" } }\n' >"$standards/package.json"
git -C "$standards" add .markdownlint-cli2.jsonc package.json
git -C "$standards" -c user.name=t -c user.email=t@example.invalid commit -qm standards
standards_sha="$(git -C "$standards" rev-parse HEAD)"
export BASE_REF='' STANDARDS_REF=main STANDARDS_URL="file://$standards" RUNNER_TEMP="$temporary_directory/runner-temp" GITHUB_STEP_SUMMARY=''
mkdir -p -- "$RUNNER_TEMP"
standards_copy="$RUNNER_TEMP/ci-workflows-standards/$standards_sha/.markdownlint-cli2.jsonc"

failures=0
fail() {
  printf 'FAIL: %s\n' "$1"
  failures=$((failures + 1))
}

run() {
  rc=0
  rm -f -- "$capture"
  out="$(cd "$caller" && PATH="$fake_bin:$PATH" CAPTURE="$capture" CONFIG="$1" \
    ANNOTATIONS=true VERSION="${version-0.0.0}" MATCHER=/matcher.json GLOBS='**/*.md !fixtures/**' \
    bash "$action_directory/run.sh" 2>&1)" || rc=$?
}

config_arguments() {
  grep -A1 -x -- '--config' "$capture" | grep -v -x -e '--config' -e '--' | paste -sd ' ' -
}

run .markdownlint-cli2.jsonc
[[ "$rc" -eq 0 ]] || fail "default: exit $rc ($out)"
used="$(config_arguments)"
[[ "$used" == "$standards_copy" ]] || fail "default: markdownlint-cli2 got --config $used"
[[ "$out" == *"config $standards_copy"* ]] || fail "default: the log does not name the config used"
grep -qx -F -- 'markdownlint-cli2@0.0.0' "$capture" || fail "default: the pinned version was not run"
grep -qx -F -- '--ignore-scripts' "$capture" || fail "default: npx did not pass --ignore-scripts"
grep -qx -F -- 'ignore_scripts=true' "$capture.env" || fail "default: npm_config_ignore_scripts was not forced true"
usercfg="$(grep '^userconfig=' "$capture.env" | cut -d= -f2-)"
[[ -n "$usercfg" && "$usercfg" != "$caller"* ]] || fail "default: npm_config_userconfig was not isolated ($usercfg)"
grep -qx -F -- '!fixtures/**' "$capture" || fail "default: a glob was expanded or dropped"

expect_empty_prefix() {
  local prefix=()
  [[ ! -f "$capture.prefix" ]] || mapfile -t prefix <"$capture.prefix"
  [[ ${#prefix[@]} -eq 1 && ${prefix[0]} != "$caller"* ]] ||
    fail "$1: npx must look for an installed copy in an empty folder outside the caller, got '${prefix[*]}'"
  [[ ! -e ${prefix[0]:-/nonexistent} ]] || fail "$1: the empty folder ${prefix[0]} was left behind"
}
expect_empty_prefix default

printf '{ "overrides": [] }\n' >"$caller/.markdownlint-cli2.jsonc"
printf '{ "overrides": [] }\n' >"$standards/.markdownlint-cli2.jsonc"
git -C "$standards" add .markdownlint-cli2.jsonc
git -C "$standards" -c user.name=t -c user.email=t@example.invalid commit -qm overrides
STANDARDS_REF="$(git -C "$standards" rev-parse HEAD)" run .markdownlint-cli2.jsonc
grep -qx -F -- "$action_directory/run-markdownlint.mjs" "$capture" || fail "merged overrides: the merge script was not run ($out)"
grep -qx -- '--merge-overrides' "$capture" || fail "merged overrides: the merge was not asked for"
expect_empty_prefix 'merged overrides'
git -C "$standards" reset -q --hard "$standards_sha"

printf '{ "config": { "MD013": true } }\n' >"$caller/.markdownlint-cli2.jsonc"
run .markdownlint-cli2.jsonc
[[ "$rc" -eq 0 ]] || fail "extension: exit $rc ($out)"
used="$(config_arguments)"
[[ "$used" == "$standards_copy" ]] || fail "extension: markdownlint-cli2 got --config $used"
[[ "$(cat -- "$capture.cwd")" == "$(cd "$caller" && pwd)" ]] || fail "extension: markdownlint-cli2 did not run in the caller's root"
rm -- "$caller/.markdownlint-cli2.jsonc"

mkdir -p -- "$caller/docs"
printf '{}\n' >"$caller/docs/custom.markdownlint-cli2.jsonc"
run docs/custom.markdownlint-cli2.jsonc
[[ "$rc" -eq 0 ]] || fail "complete override: exit $rc ($out)"
used="$(config_arguments)"
[[ "$used" == docs/custom.markdownlint-cli2.jsonc ]] || fail "complete override: markdownlint-cli2 got --config $used"
rm -r -- "$caller/docs"

FAKE_STATUS=1 run .markdownlint-cli2.jsonc
[[ "$rc" -eq 1 ]] || fail "findings: exit $rc, want 1"
[[ "$out" == *"::remove-matcher owner=markdownlint-cli2::"* ]] || fail "findings: the matcher was left registered"

run docs/.markdownlint-cli2.jsonc
[[ "$rc" -eq 2 ]] || fail "missing custom config: exit $rc, want 2"
[[ ! -f "$capture" ]] || fail "missing custom config: markdownlint-cli2 ran"
[[ "$out" == *"::error::config file not found: docs/.markdownlint-cli2.jsonc. Fix: "*"Not a fix: "* ]] ||
  fail "missing custom config: unexpected message ($out)"

git -C "$standards" rm -q .markdownlint-cli2.jsonc
git -C "$standards" -c user.name=t -c user.email=t@example.invalid commit -qm 'drop config'
STANDARDS_REF="$(git -C "$standards" rev-parse HEAD)" run .markdownlint-cli2.jsonc
[[ "$rc" -eq 2 ]] || fail "missing standards config: exit $rc, want 2"
[[ "$out" == *"has no .markdownlint-cli2.jsonc"* ]] || fail "missing standards config: unexpected message ($out)"
[[ ! -f "$capture" ]] || fail "missing standards config: markdownlint-cli2 ran"

expect_version() {
  local label="$1" want="$2" source="$3"
  [[ "$rc" -eq 0 ]] || fail "$label: exit $rc ($out)"
  grep -qx -F -- "markdownlint-cli2@$want" "$capture" || fail "$label: markdownlint-cli2 $want was not run ($(<"$capture"))"
  [[ "$out" == *"markdownlint-cli2 $want from $source"* ]] || fail "$label: the log does not name the version and its source ($out)"
}

STANDARDS_REF="$standards_sha" run .markdownlint-cli2.jsonc
expect_version 'explicit version' 0.0.0 'the version input'

STANDARDS_REF="$standards_sha" version='' run .markdownlint-cli2.jsonc
expect_version 'default version' 1.2.3 'package.json of melodic-software/standards'

printf '{}\n' >"$caller/custom.markdownlint-cli2.jsonc"
STANDARDS_REF="$standards_sha" version='' run custom.markdownlint-cli2.jsonc
expect_version 'default version with a custom config' 1.2.3 'package.json of melodic-software/standards'
rm -- "$caller/custom.markdownlint-cli2.jsonc"

commit_package() {
  printf '%s\n' "$1" >"$standards/package.json"
  git -C "$standards" add package.json
  git -C "$standards" -c user.name=t -c user.email=t@example.invalid commit -qm package
  STANDARDS_REF="$(git -C "$standards" rev-parse HEAD)"
}

git -C "$standards" checkout -q "$standards_sha" -- .markdownlint-cli2.jsonc
commit_package '{ "dependencies": { "markdownlint-cli2": "4.5.6" } }'
version='' run .markdownlint-cli2.jsonc
expect_version 'default version from dependencies' 4.5.6 'package.json of melodic-software/standards'

while IFS='|' read -r found package; do
  commit_package "$package"
  version='' run .markdownlint-cli2.jsonc
  [[ "$rc" -eq 2 ]] || fail "version $found: exit $rc, want 2"
  [[ ! -f "$capture" ]] || fail "version $found: markdownlint-cli2 ran"
  [[ "$out" == *"::error::markdownlint: package.json of melodic-software/standards at $STANDARDS_REF "*"has '$found'. Fix: "*"Not a fix: "* ]] ||
    fail "version $found: unexpected message ($out)"
done <<'PACKAGES'
none|{ "devDependencies": {} }
none|not JSON
^1.2.3|{ "devDependencies": { "markdownlint-cli2": "^1.2.3" } }
latest|{ "devDependencies": { "markdownlint-cli2": "latest" } }
PACKAGES

git -C "$standards" rm -q package.json
git -C "$standards" -c user.name=t -c user.email=t@example.invalid commit -qm 'drop package.json'
STANDARDS_REF="$(git -C "$standards" rev-parse HEAD)" version='' run .markdownlint-cli2.jsonc
[[ "$rc" -eq 2 && "$out" == *"has 'none'. Fix: "* ]] || fail "missing package.json: exit $rc ($out)"
[[ ! -f "$capture" ]] || fail "missing package.json: markdownlint-cli2 ran"
STANDARDS_REF=main

STANDARDS_REF="$standards_sha" run .markdownlint-cli2.jsonc
[[ "$out" == *'checks every file, because this run has no base branch'* ]] || fail "no base branch: the log does not name the scope ($out)"
STANDARDS_REF="$standards_sha" BASE_REF=main run .markdownlint-cli2.jsonc
[[ "$rc" -eq 0 ]] || fail "base branch: exit $rc ($out)"
grep -qx main < <(grep -A1 -x -- '--base-ref' "$capture") || fail "base branch: it was not passed on ($(<"$capture"))"
if grep -qx -- '--merge-overrides' "$capture"; then fail "base branch: overrides were merged without a second set"; fi

grep -qF "BASE_REF: \${{ github.base_ref || github.event.merge_group.base_ref }}" "$action_directory/action.yml" ||
  fail "action.yml does not forward the base branch"
grep -qF "STANDARDS_REF: \${{ inputs.standards-ref }}" "$action_directory/action.yml" ||
  fail "action.yml does not forward standards-ref"
grep -qF "run: bash \"\$GITHUB_ACTION_PATH/run.sh\"" "$action_directory/action.yml" ||
  fail "action.yml does not run the tested runner"

printf '{ "config": { "MD013": false }, "overrides": [{ "filter": ["CLAUDE.md"], "config": { "MD041": false }, "combine": "merge" }] }\n' \
  >"$standards/.markdownlint-cli2.jsonc"
git -C "$standards" add .markdownlint-cli2.jsonc
git -C "$standards" -c user.name=t -c user.email=t@example.invalid commit -qm 'add standards override'
standards_ov_sha="$(git -C "$standards" rev-parse HEAD)"
standards_ov_copy="$RUNNER_TEMP/ci-workflows-standards/$standards_ov_sha/.markdownlint-cli2.jsonc"

STANDARDS_REF="$standards_ov_sha" run .markdownlint-cli2.jsonc
[[ "$rc" -eq 0 ]] || fail "standards overrides without root config: exit $rc ($out)"
grep -qx -F -- 'markdownlint-cli2@0.0.0' "$capture" ||
  fail "standards overrides without root config: expected direct markdownlint-cli2 invocation"

printf '{ "overrides": [{ "filter": ["docs/other.md"], "config": { "MD041": false }, "combine": "merge" }] }\n' \
  >"$caller/.markdownlint-cli2.jsonc"
STANDARDS_REF="$standards_ov_sha" run .markdownlint-cli2.jsonc
[[ "$rc" -eq 0 ]] || fail "standards overrides with root config: exit $rc ($out)"
grep -qx -F -- '--package=markdownlint-cli2@0.0.0' "$capture" ||
  fail "standards overrides with root config: did not pass --package=markdownlint-cli2@0.0.0"
grep -qx -F -- '--ignore-scripts' "$capture" ||
  fail "standards overrides with root config: did not pass --ignore-scripts"
grep -qx -F -- "$action_directory/run-markdownlint.mjs" "$capture" ||
  fail "standards overrides with root config: did not invoke run-markdownlint.mjs"
used="$(config_arguments)"
[[ "$used" == "$standards_ov_copy" ]] ||
  fail "standards overrides with root config: got --config $used"
grep -qx -F -- '!fixtures/**' "$capture" ||
  fail "standards overrides with root config: a glob was dropped"
rm -- "$caller/.markdownlint-cli2.jsonc"

printf 'export default { overrides: [] };\n' >"$caller/.markdownlint-cli2.mjs"
STANDARDS_REF="$standards_ov_sha" run .markdownlint-cli2.jsonc
[[ "$rc" -eq 2 ]] || fail "dynamic mjs root config: exit $rc, want 2 ($out)"
[[ ! -f "$capture" ]] || fail "dynamic mjs root config: npx ran despite executable JS config"
rm -- "$caller/.markdownlint-cli2.mjs"

mkdir -p -- "$caller/nested"
printf 'module.exports = {};\n' >"$caller/nested/.markdownlint-cli2.cjs"
STANDARDS_REF="$standards_ov_sha" run .markdownlint-cli2.jsonc
[[ "$rc" -eq 2 ]] || fail "nested dynamic cjs config: exit $rc, want 2 ($out)"
[[ ! -f "$capture" ]] || fail "nested dynamic cjs config: npx ran despite nested executable JS config"
rm -r -- "$caller/nested"

printf 'module.exports = {};\n' >"$caller/custom.cjs"
run custom.cjs
[[ "$rc" -eq 2 ]] || fail "explicit cjs config: exit $rc, want 2 ($out)"
[[ ! -f "$capture" ]] || fail "explicit cjs config: npx ran despite explicit .cjs config"
rm -- "$caller/custom.cjs"

if [[ "$failures" -ne 0 ]]; then
  printf '%s failure(s)\n' "$failures"
  exit 1
fi
echo "markdownlint run.sh: all checks passed"
