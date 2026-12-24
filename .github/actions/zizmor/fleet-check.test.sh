#!/usr/bin/env bash
set -euo pipefail

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir -- "$work/bin" "$work/runner"
version=$(yq '.inputs.version.default' "$action_directory/action.yml")

export GIT_CONFIG_GLOBAL="$work/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name fixture
git config --global user.email fixture@example.com
git config --global init.defaultBranch main
git config --global uploadpack.allowAnySHA1InWant true
git config --global "url.file://$work/remotes/.insteadOf" https://github.com/

cat >"$work/bin/gh" <<'FAKE'
#!/usr/bin/env bash
cat -- "${REPOSITORIES:?}"
FAKE
cat >"$work/bin/zizmor" <<'FAKE'
#!/usr/bin/env bash
if [[ "$1" == --version ]]; then
  echo "zizmor ${FAKE_VERSION:?}"
  exit 0
fi
for argument in "$@"; do
  [[ "$argument" != --config=* ]] || cp -- "${argument#--config=}" "${CALLS:?}.config"
done
echo "$(git remote get-url origin | sed 's|.*/||; s|\.git$||') ${*##*/cache }" >>"${CALLS:?}"
echo '[]'
FAKE
chmod +x "$work/bin/gh" "$work/bin/zizmor"

remote() {
  local repository=$1 file=$2 directory="$work/remotes/$1.git"
  mkdir -p -- "$directory/$(dirname -- "$file")"
  cat >"$directory/$file"
  git -C "$directory" init -q
  git -C "$directory" add -A
  git -C "$directory" commit -qm "$repository"
}

caller() {
  local repository=$1 file=$2 reusable=$3 inputs=$4
  remote "$repository" ".github/workflows/$file" <<YAML
on: pull_request
jobs:
  check:
    uses: melodic-software/ci-workflows/.github/workflows/$reusable@main
    with: $inputs
YAML
}

remote melodic-software/standards .github/zizmor.yaml <<<$'rules:\n  dependabot-cooldown:\n    config:\n      days: 3'
caller octo/audit pr-require-checks.yml pr-audit-workflows.yml '{ paths: .github, fail-on-severity: high }'
caller octo/inline _pr-run-checks.yml run-checks.yml '{ run-zizmor: true }'
caller octo/inline-paths pr-require-checks.yml run-checks.yml \
  "{ run-zizmor: true, options-json: '{\"zizmor-paths\":\"docs\"}' }"
caller octo/by-default pr-require-checks.yml run-checks.yml '{ runner-role: LIGHT }'
caller octo/off-in-options pr-require-checks.yml run-checks.yml \
  "{ run-zizmor: true, options-json: '{\"zizmor\":false}' }"
caller octo/refused-setting pr-require-checks.yml run-checks.yml '{ runner-role: LIGHT }'
remote octo/refused-setting automation.json <<<'{"checks":{"runChecks":{"zizmor":false}}}'
caller octo/broken-settings pr-require-checks.yml run-checks.yml '{ runner-role: LIGHT }'
remote octo/broken-settings automation.json <<<'{nope'
remote octo/other-owner .github/workflows/pr-require-checks.yml <<'YAML'
on: pull_request
jobs:
  other:
    uses: other/repository/.github/workflows/run-checks.yml@main
    with: { unrelated: true }
  own:
    uses: ./.github/workflows/run-checks.yml
YAML
caller octo/unknown-input pr-require-checks.yml pr-audit-workflows.yml '{ path: . }'
caller octo/computed-options pr-require-checks.yml run-checks.yml \
  "{ run-zizmor: true, options-json: '\${{ vars.OPTIONS }}' }"
mkdir -- "$work/remotes/octo/inline-paths.git/docs"
remote octo/audit action.yml <<<'name: Root'
remote octo/inline action.yml <<<'name: Root'

caller octo/bad-config pr-require-checks.yml pr-audit-workflows.yml '{ paths: . }'
remote octo/bad-config .github/zizmor.yaml <<<$'rules:\n  dangerous-triggers:\n    disable: true'

caller octo/unread-overlay pr-require-checks.yml pr-audit-workflows.yml '{ paths: . }'
remote octo/unread-overlay .github/zizmor-local.yaml <<<$'rules:\n  dangerous-triggers:\n    disable: true'
caller octo/base-config pr-require-checks.yml pr-audit-workflows.yml '{ paths: . }'
remote octo/base-config .github/zizmor.yaml <<<$'rules:\n  dependabot-cooldown:\n    config:\n      days: 99'
remote octo/base-config .github/zizmor-local.yaml <<<$'rules:\n  dangerous-triggers:\n    ignore:\n      - local.yml'

source_root="$(git -C "$action_directory" rev-parse --show-toplevel)"
default_off="$work/default-off/.github"
mkdir -- "$work/default-off"
cp -R -- "$source_root/.github" "$source_root/packages" "$source_root/package.json" "$work/default-off/"
yq -i -o=json '.runChecks.zizmor = false' "$default_off/actions/resolve-run-checks-options/check-defaults.json"

failures=0
fail() {
  printf 'FAIL: %s\n%s\n' "$1" "$out"
  failures=$((failures + 1))
}

fleet_from() {
  local directory=$1
  shift
  printf '%s\n' "$@" >"$work/repositories"
  : >"$work/calls"
  rc=0
  out=$(PATH="$work/bin:$PATH" ZIZMOR="$work/bin/zizmor" FAKE_VERSION="$version" CALLS="$work/calls" \
    REPOSITORIES="$work/repositories" GH_TOKEN=token RUNNER_TEMP="$work/runner" \
    bash "$directory/fleet-check.sh" 2>&1) || rc=$?
}

fleet() {
  fleet_from "$action_directory" "$@"
}

fleet octo/audit octo/inline octo/inline-paths octo/by-default octo/off-in-options octo/refused-setting
[[ $rc -eq 0 && "$out" == *'callers=5 failed=0'* ]] || fail 'callers of either reusable are found in any workflow file'
for expected in 'audit .*-- \.github/workflows/pr-require-checks\.yml$' 'inline .*-- \.github/workflows/_pr-run-checks\.yml action\.yml$' 'inline-paths .*-- docs$' 'by-default .*-- \.github/workflows/pr-require-checks\.yml$' 'refused-setting .*-- \.github/workflows/pr-require-checks\.yml$'; do
  grep -qE "^$expected" "$work/calls" || fail "the caller's paths, or the reusable's default, reach zizmor: $expected"
done

[[ "$out" == *'octo/off-in-options calls run-checks.yml with the workflow audit off'* ]] || fail 'a caller that turns the audit off is named'
! grep -q '^off-in-options ' "$work/calls" || fail 'a caller that turns the audit off is not audited'

fleet octo/unknown-input octo/audit
[[ $rc -eq 1 && "$out" == *'octo/unknown-input passes inputs pr-audit-workflows.yml does not declare: path'* ]] ||
  fail 'an input the reusable does not declare fails its caller'
[[ $(wc -l <"$work/calls") -eq 1 ]] || fail 'one failed caller does not stop the next'

fleet octo/computed-options
[[ $rc -eq 1 && "$out" == *'options this check cannot read'* ]] || fail 'options that are not a JSON literal fail with the way to fix them'

fleet octo/broken-settings
[[ $rc -eq 1 && "$out" == *'automation.json must be valid JSON'*'Fix: correct the option or file that it names'* ]] ||
  fail 'a broken automation.json fails with the way to fix it'

fleet octo/other-owner octo/inline
[[ $rc -eq 0 && "$out" == *'callers=1 failed=0'* && "$out" != *other-owner* ]] || fail 'a run-checks.yml of another repository is not a caller'

fleet_from "$default_off/actions/zizmor" octo/by-default octo/inline
[[ $rc -eq 0 && "$out" == *'callers=1 failed=0'* && "$out" == *'octo/by-default calls run-checks.yml with the workflow audit off'* ]] ||
  fail 'with a shared default of off, only a caller that sets run-zizmor is audited'
grep -q '^inline ' "$work/calls" || fail 'run-zizmor: true reaches the resolver'

fleet octo/bad-config
[[ $rc -eq 1 && ! -s "$work/calls" && "$out" == *'does not merge onto standards'* ]] || fail 'a config that does not merge fails its caller before zizmor runs'

fleet octo/unread-overlay
[[ $rc -eq 0 && $(wc -l <"$work/calls") -eq 1 ]] || fail "a local overlay without a base config is not read, as in the caller's own run"

fleet octo/base-config
[[ $rc -eq 0 && "$(<"$work/calls.config")" == *local.yml* && "$(<"$work/calls.config")" != *'days: 99'* ]] ||
  fail "a base config's local overlay is merged onto standards' config, as in the caller's own run"

fleet octo/off-in-options
[[ $rc -eq 2 && "$out" == *'no public repository of melodic-software runs the workflow audit'*'remove zizmor: false, or its alias zizmorEnabled: false, from their options-json'* ]] || fail 'a fleet without an audited caller fails'

fleet octo/absent
[[ $rc -eq 2 && "$out" == *'octo/absent could not be cloned'* ]] || fail 'a repository that cannot be cloned fails'

((failures == 0)) || exit 1
echo 'all fleet-check cases passed'
