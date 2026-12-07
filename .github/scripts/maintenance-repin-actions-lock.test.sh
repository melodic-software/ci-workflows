#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
relock_sh="$script_dir/../actions/repin-actions-lock/relock.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

init_repo() {
  local dir="$1"
  mkdir -p "$dir/.github/workflows"
  git -C "$dir" init -q
  git -C "$dir" config user.name test
  git -C "$dir" config user.email test@example.com
  printf 'version: v0.0.3\ndependencies:\n  a@main:\n    commit: sha1-000\n' >"$dir/.github/workflows/actions.lock"
  git -C "$dir" add .github/workflows/actions.lock
  git -C "$dir" commit -q -m 'init'
}

cat >"$tmp/gh-noop" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
exit 0
SH
chmod +x "$tmp/gh-noop"

cat >"$tmp/gh-change" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
if [[ "$1" == actions-lock && "$2" == --relock ]]; then
  printf 'version: v0.0.3\ndependencies:\n  a@main:\n    commit: sha1-111\n' >.github/workflows/actions.lock
fi
if [[ "$1 $2" == "pr list" ]]; then
  printf '%s\n' "${EXISTING_PR_URL:-}"
fi
if [[ "$1 $2" == "pr create" ]]; then
  printf 'https://github.com/o/r/pull/99\n'
fi
exit 0
SH
chmod +x "$tmp/gh-change"

echo '=== unknown command exits 2 ==='
rc=0
RELOCK_COMMAND=bogus bash "$relock_sh" 2>"$tmp/err" || rc=$?
((rc == 2)) || fail "expected exit 2 on unknown command, got $rc"

echo '=== missing lockfile exits 2 ==='
mkdir -p "$tmp/empty"
rc=0
(cd "$tmp/empty" && RELOCK_COMMAND=relock RELOCK_GH_BIN="$tmp/gh-noop" GH_LOG="$tmp/log" bash "$relock_sh") 2>"$tmp/err" || rc=$?
((rc == 2)) || fail "expected exit 2 on missing lockfile, got $rc"

echo '=== no-op relock emits changed=false and passes --no-narrow --no-onboard ==='
init_repo "$tmp/repo1"
: >"$tmp/log1"
: >"$tmp/out1"
(cd "$tmp/repo1" && RELOCK_COMMAND=relock RELOCK_GH_BIN="$tmp/gh-noop" GH_LOG="$tmp/log1" GITHUB_OUTPUT="$tmp/out1" bash "$relock_sh")
grep -q '^changed=false$' "$tmp/out1" || fail "expected changed=false in $(cat "$tmp/out1")"
grep -q '^actions-lock --relock --no-narrow --no-interactive --no-onboard$' "$tmp/log1" || fail "expected exact --no-narrow --no-onboard flags in $(cat "$tmp/log1")"

echo '=== changed relock writes patch and restores clean tree ==='
init_repo "$tmp/repo2"
: >"$tmp/log2"
: >"$tmp/out2"
(cd "$tmp/repo2" && RELOCK_COMMAND=relock RELOCK_GH_BIN="$tmp/gh-change" GH_LOG="$tmp/log2" GITHUB_OUTPUT="$tmp/out2" RUNNER_TEMP="$tmp" bash "$relock_sh")
grep -q '^changed=true$' "$tmp/out2" || fail "expected changed=true"
patch_path="$(sed -n 's/^patch-file=//p' "$tmp/out2")"
[[ -s "$patch_path" ]] || fail "expected non-empty patch file at '$patch_path'"
grep -q '+    commit: sha1-111' "$patch_path" || fail "expected updated commit in patch"
git -C "$tmp/repo2" diff --quiet || fail "expected working tree restored clean after patch creation"

echo '=== dry-run relock emits changed=true with empty patch-file ==='
: >"$tmp/out3"
(cd "$tmp/repo2" && RELOCK_COMMAND=relock RELOCK_DRY_RUN=true RELOCK_GH_BIN="$tmp/gh-change" GH_LOG="$tmp/log2" GITHUB_OUTPUT="$tmp/out3" RUNNER_TEMP="$tmp" bash "$relock_sh")
grep -q '^changed=true$' "$tmp/out3" || fail "expected changed=true on dry-run"
grep -q '^patch-file=$' "$tmp/out3" || fail "expected empty patch-file on dry-run"

echo '=== publish-pr creates PR and arms auto-merge when absent ==='
: >"$tmp/log4"
RELOCK_COMMAND=publish-pr RELOCK_GH_BIN="$tmp/gh-change" GH_LOG="$tmp/log4" GITHUB_REPOSITORY=o/r bash "$relock_sh"
grep -q '^pr create --repo o/r --head chore/refresh-actions-lock --base main ' "$tmp/log4" || fail "expected pr create"
grep -q '^pr merge https://github.com/o/r/pull/99 --squash --auto$' "$tmp/log4" || fail "expected pr merge --squash --auto"

echo '=== publish-pr reuses existing PR when already open ==='
: >"$tmp/log5"
EXISTING_PR_URL='https://github.com/o/r/pull/42' RELOCK_COMMAND=publish-pr RELOCK_GH_BIN="$tmp/gh-change" GH_LOG="$tmp/log5" GITHUB_REPOSITORY=o/r bash "$relock_sh"
if grep -q '^pr create ' "$tmp/log5"; then fail "must not create duplicate PR when one is open"; fi
grep -q '^pr merge https://github.com/o/r/pull/42 --squash --auto$' "$tmp/log5" || fail "expected auto-merge on existing PR"

echo 'all maintenance-repin-actions-lock tests passed'
