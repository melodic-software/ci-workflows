#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

standards_dir="$temporary_directory/standards"
mkdir -p -- "$standards_dir/components/max-file-lines"
capture_file="$temporary_directory/captured-args"
cat >"$standards_dir/components/max-file-lines/check-max-file-lines.mjs" <<'JS'
import fs from "node:fs";
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify(process.argv.slice(2)));
JS

failures=0
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  failures=$((failures + 1))
}

init_repo() {
  local dir="$1"
  mkdir -p -- "$dir"
  git -C "$dir" -c init.defaultBranch=main init -q
  git -C "$dir" config user.name "CI Test"
  git -C "$dir" config user.email "ci-test@example.invalid"
}

run_check() {
  local repo="$1" mode="$2" base_ref="$3"
  rm -f -- "$capture_file"
  (
    cd "$repo"
    STANDARDS_DIR="$standards_dir" MODE="$mode" BASE_REF="$base_ref" CAPTURE_FILE="$capture_file" \
      bash "$action_dir/run.sh" check
  )
}

echo 'case: PR deleting .github/max-file-lines.json cannot downgrade auto mode to advisory'
repo_del="$temporary_directory/repo-del"
init_repo "$repo_del"
mkdir -p -- "$repo_del/.github"
printf '{"files":{}}\n' >"$repo_del/.github/max-file-lines.json"
git -C "$repo_del" add -A
git -C "$repo_del" commit -qm 'base with config'
base_sha="$(git -C "$repo_del" rev-parse HEAD)"
git -C "$repo_del" update-ref refs/remotes/origin/main "$base_sha"
git -C "$repo_del" checkout -q -b pr-branch
rm -- "$repo_del/.github/max-file-lines.json"
git -C "$repo_del" add -A
git -C "$repo_del" commit -qm 'pr deletes config'

run_check "$repo_del" auto main
captured="$(<"$capture_file")"
if [[ "$captured" != *'"--mode","enforcing"'* ]]; then
  fail "expected --mode enforcing when origin/main has config, got: $captured"
fi

echo 'case: repo without config on base or head stays advisory in auto mode'
repo_none="$temporary_directory/repo-none"
init_repo "$repo_none"
printf 'hello\n' >"$repo_none/README.md"
git -C "$repo_none" add -A
git -C "$repo_none" commit -qm 'base without config'
git -C "$repo_none" update-ref refs/remotes/origin/main "$(git -C "$repo_none" rev-parse HEAD)"

run_check "$repo_none" auto main
captured="$(<"$capture_file")"
if [[ "$captured" != *'"--mode","advisory"'* ]]; then
  fail "expected --mode advisory when neither base nor head has config, got: $captured"
fi

echo 'case: PR adding .github/max-file-lines.json enforces in auto mode'
mkdir -p -- "$repo_none/.github"
printf '{"files":{}}\n' >"$repo_none/.github/max-file-lines.json"
run_check "$repo_none" auto main
captured="$(<"$capture_file")"
if [[ "$captured" != *'"--mode","enforcing"'* ]]; then
  fail "expected --mode enforcing when PR adds config, got: $captured"
fi

echo 'case: fetch deepens shallow pull merge checkout so merge-base resolves M0 even after 60 main commits'
origin_repo="$temporary_directory/origin"
init_repo "$origin_repo"
printf 'v0\n' >"$origin_repo/a.txt"
git -C "$origin_repo" add -A
git -C "$origin_repo" commit -qm 'M0'
m0_sha="$(git -C "$origin_repo" rev-parse HEAD)"
git -C "$origin_repo" checkout -q -b pr
printf 'pr\n' >"$origin_repo/b.txt"
git -C "$origin_repo" add -A
git -C "$origin_repo" commit -qm 'P1'
p1_sha="$(git -C "$origin_repo" rev-parse HEAD)"
git -C "$origin_repo" checkout -q --detach "$m0_sha"
git -C "$origin_repo" merge -q --no-ff -m 'Merge P1 into M0' "$p1_sha"
merge_sha="$(git -C "$origin_repo" rev-parse HEAD)"
git -C "$origin_repo" update-ref refs/pull/1/merge "$merge_sha"
git -C "$origin_repo" checkout -q main
for i in $(seq 1 60); do
  printf 'v%s\n' "$i" >"$origin_repo/a.txt"
  git -C "$origin_repo" add -A
  git -C "$origin_repo" commit -qm "M$i"
done

ws_shallow="$temporary_directory/ws-shallow"
init_repo "$ws_shallow"
git -C "$ws_shallow" remote add origin "file://$origin_repo"
git -C "$ws_shallow" fetch -q --no-tags --depth=1 origin refs/pull/1/merge:refs/remotes/pull/1/merge
git -C "$ws_shallow" checkout -q --detach refs/remotes/pull/1/merge
(
  cd "$ws_shallow"
  env -u GITHUB_REF BASE_REF=main bash "$action_dir/run.sh" fetch
)
actual_mb="$(git -C "$ws_shallow" merge-base refs/remotes/origin/main HEAD 2>/dev/null || true)"
if [[ "$actual_mb" != "$m0_sha" ]]; then
  fail "expected shallow fetch merge-base $m0_sha, got: ${actual_mb:-<none>}"
fi

echo 'case: fetch still deepens when origin/main already exists at depth=1 without merge-base'
ws_prefetched="$temporary_directory/ws-prefetched"
init_repo "$ws_prefetched"
git -C "$ws_prefetched" remote add origin "file://$origin_repo"
git -C "$ws_prefetched" fetch -q --no-tags --depth=1 origin refs/pull/1/merge:refs/remotes/pull/1/merge
git -C "$ws_prefetched" checkout -q --detach refs/remotes/pull/1/merge
git -C "$ws_prefetched" fetch -q --no-tags --depth=1 origin refs/heads/main:refs/remotes/origin/main
(
  cd "$ws_prefetched"
  env -u GITHUB_REF BASE_REF=main bash "$action_dir/run.sh" fetch
)
actual_mb_prefetched="$(git -C "$ws_prefetched" merge-base refs/remotes/origin/main HEAD 2>/dev/null || true)"
if [[ "$actual_mb_prefetched" != "$m0_sha" ]]; then
  fail "expected prefetched shallow fetch merge-base $m0_sha, got: ${actual_mb_prefetched:-<none>}"
fi

echo 'case: fetch finds the merge-base when GitHub replaced the pull merge commit after checkout'
git -C "$origin_repo" config uploadpack.allowAnySHA1InWant true
git -C "$origin_repo" update-ref refs/pull/2/merge "$merge_sha"
ws_replaced="$temporary_directory/ws-replaced"
init_repo "$ws_replaced"
git -C "$ws_replaced" remote add origin "file://$origin_repo"
git -C "$ws_replaced" fetch -q --no-tags --depth=1 origin refs/pull/2/merge:refs/remotes/pull/2/merge
git -C "$ws_replaced" checkout -q --detach refs/remotes/pull/2/merge
git -C "$origin_repo" checkout -q --detach main
git -C "$origin_repo" merge -q --no-ff -m 'Merge P1 into M60' "$p1_sha"
git -C "$origin_repo" update-ref refs/pull/2/merge HEAD
git -C "$origin_repo" update-ref -d refs/pull/1/merge
git -C "$origin_repo" checkout -q main
(
  cd "$ws_replaced"
  env -u GITHUB_REF BASE_REF=main bash "$action_dir/run.sh" fetch
)
actual_mb_replaced="$(git -C "$ws_replaced" merge-base refs/remotes/origin/main HEAD 2>/dev/null || true)"
if [[ "$actual_mb_replaced" != "$m0_sha" ]]; then
  fail "expected replaced pull merge fetch merge-base $m0_sha, got: ${actual_mb_replaced:-<none>}"
fi
git -C "$origin_repo" update-ref refs/pull/1/merge "$merge_sha"
git -C "$origin_repo" config --unset uploadpack.allowAnySHA1InWant

echo 'case: fetch on a full clone does not turn the repository shallow'
ws_full="$temporary_directory/ws-full"
git clone -q --branch pr "file://$origin_repo" "$ws_full"
git -C "$ws_full" update-ref -d refs/remotes/origin/main
(
  cd "$ws_full"
  env -u GITHUB_REF BASE_REF=main bash "$action_dir/run.sh" fetch
)
if [[ "$(git -C "$ws_full" rev-parse --is-shallow-repository)" != "false" ]]; then
  fail "expected full clone to remain non-shallow after fetch"
fi
actual_mb_full="$(git -C "$ws_full" merge-base refs/remotes/origin/main HEAD 2>/dev/null || true)"
if [[ "$actual_mb_full" != "$m0_sha" ]]; then
  fail "expected full clone merge-base $m0_sha, got: ${actual_mb_full:-<none>}"
fi

echo 'case: merge_group refs/heads/main base-ref normalizes to main for fetch and check'
ws_mg="$temporary_directory/ws-merge-group"
init_repo "$ws_mg"
git -C "$ws_mg" remote add origin "file://$origin_repo"
git -C "$ws_mg" fetch -q --no-tags --depth=1 origin refs/pull/1/merge:refs/remotes/pull/1/merge
git -C "$ws_mg" checkout -q --detach refs/remotes/pull/1/merge
(
  cd "$ws_mg"
  env -u GITHUB_REF BASE_REF=refs/heads/main bash "$action_dir/run.sh" fetch
)
actual_mb_mg="$(git -C "$ws_mg" merge-base refs/remotes/origin/main HEAD 2>/dev/null || true)"
if [[ "$actual_mb_mg" != "$m0_sha" ]]; then
  fail "expected merge_group refs/heads/main fetch merge-base $m0_sha, got: ${actual_mb_mg:-<none>}"
fi
run_check "$repo_del" auto refs/heads/main
captured="$(<"$capture_file")"
if [[ "$captured" != *'"--mode","enforcing"'* || "$captured" != *'"--base-ref","origin/main"'* ]]; then
  fail "expected refs/heads/main check to enforce against origin/main, got: $captured"
fi

echo 'case: non-branch refs/* base-ref fails clearly'
if (
  cd "$ws_mg"
  BASE_REF=refs/tags/v1 bash "$action_dir/run.sh" fetch
) >/dev/null 2>&1; then
  fail "expected refs/tags/v1 base-ref to fail"
fi

if [[ "$failures" -ne 0 ]]; then
  printf '%s check-max-file-lines test(s) failed\n' "$failures" >&2
  exit 1
fi
echo 'All check-max-file-lines run.sh tests passed.'
