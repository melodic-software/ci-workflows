#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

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
    STANDARDS_DIR="$standards_dir" MODE="$mode" BASE_REF="$base_ref" REPO=owner/repository CAPTURE_FILE="$capture_file" \
      bash "$action_dir/run.sh" check
  )
}

runner_temp="$temporary_directory/runner-temp"
fetch_log="$temporary_directory/fetches"
shim_directory="$temporary_directory/bin"
mkdir -p -- "$runner_temp" "$shim_directory"
cat >"$shim_directory/git" <<SH
#!/usr/bin/env bash
if [[ "\$1" == fetch ]]; then
  printf '%s\n' "\$*" >>"$fetch_log"
fi
exec "$(command -v git)" "\$@"
SH
chmod +x "$shim_directory/git"

run_fetch() {
  local workspace="$1" base_ref="$2"
  fetch_status=0
  : >"$fetch_log"
  PATH="$shim_directory:$PATH" RUNNER_TEMP="$runner_temp" BASE_REF="$base_ref" \
    env -C "$workspace" bash "$action_dir/run.sh" fetch || fetch_status=$?
  mapfile -t fetches <"$fetch_log"
}

expect_arguments() {
  local label="$1" expected="$2" captured
  captured="$(<"$capture_file")"
  if [[ "$captured" != "$expected" ]]; then
    fail "$label: expected $expected, got: $captured"
  fi
}

repo_checked="$temporary_directory/repo-checked"
init_repo "$repo_checked"
git -C "$repo_checked" commit -q --allow-empty -m 'base'
git -C "$repo_checked" update-ref refs/remotes/origin/main HEAD
for_repository='"--repo","owner/repository"'
against_main='"--base-ref","refs/remotes/origin/main"'

echo 'case: auto enforces against the base branch in a repository without .github/max-file-lines.json'
run_check "$repo_checked" auto main
expect_arguments 'auto with a base' "[\"--root\",\".\",\"--mode\",\"enforcing\",$for_repository,$against_main]"

echo 'case: enforcing stays enforcing with a base branch'
run_check "$repo_checked" enforcing main
expect_arguments 'enforcing with a base' "[\"--root\",\".\",\"--mode\",\"enforcing\",$for_repository,$against_main]"

echo 'case: advisory fails before the checker runs and says which setting to delete'
rm -f -- "$capture_file"
if refusal="$(STANDARDS_DIR="$standards_dir" MODE=advisory CAPTURE_FILE="$capture_file" \
  env -C "$repo_checked" bash "$action_dir/run.sh" check 2>&1)"; then
  fail 'expected advisory to fail'
fi
[[ ! -e "$capture_file" ]] || fail 'expected the checker not to run in advisory mode'
[[ $refusal == *'maxFileLinesMode in automation.json'*'Fix: delete that setting'*'Not a fix: '* ]] ||
  fail "advisory gave another message: $refusal"

echo 'case: a base branch that was not fetched still reaches the checker, which rejects it'
run_check "$repo_checked" auto absent
expect_arguments 'auto with an absent base' '["--root",".","--mode","enforcing","--repo","owner/repository","--base-ref","refs/remotes/origin/absent"]'

echo 'case: no base branch passes no base to the checker'
run_check "$repo_checked" auto ''
expect_arguments 'auto without a base' '["--root",".","--mode","enforcing","--repo","owner/repository"]'

echo 'case: an unknown mode fails'
if STANDARDS_DIR="$standards_dir" MODE=strict env -C "$repo_checked" bash "$action_dir/run.sh" check 2>/dev/null; then
  fail 'expected an unknown mode to fail'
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
run_fetch "$ws_shallow" main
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
run_fetch "$ws_prefetched" main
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
run_fetch "$ws_replaced" main
actual_mb_replaced="$(git -C "$ws_replaced" merge-base refs/remotes/origin/main HEAD 2>/dev/null || true)"
if [[ "$actual_mb_replaced" != "$m0_sha" ]]; then
  fail "expected replaced pull merge fetch merge-base $m0_sha, got: ${actual_mb_replaced:-<none>}"
fi
git -C "$origin_repo" update-ref refs/pull/1/merge "$merge_sha"
git -C "$origin_repo" config --unset uploadpack.allowAnySHA1InWant

echo 'case: fetch reaches a merge base 60 commits below a tested commit whose pull ref moved after checkout'
git -C "$origin_repo" checkout -q -b long-pr "$m0_sha"
for i in $(seq 1 60); do
  git -C "$origin_repo" commit -q --allow-empty -m "L$i"
done
git -C "$origin_repo" update-ref refs/pull/3/merge HEAD
ws_moved="$temporary_directory/ws-moved"
init_repo "$ws_moved"
git -C "$ws_moved" remote add origin "file://$origin_repo"
git -C "$ws_moved" fetch -q --no-tags --depth=1 origin refs/pull/3/merge:refs/remotes/pull/3/merge
git -C "$ws_moved" checkout -q --detach refs/remotes/pull/3/merge
ws_fifty="$temporary_directory/ws-fifty"
init_repo "$ws_fifty"
git -C "$ws_fifty" remote add origin "file://$origin_repo"
git -C "$ws_fifty" fetch -q --no-tags --depth=50 origin refs/pull/3/merge:refs/remotes/pull/3/merge
git -C "$ws_fifty" checkout -q --detach refs/remotes/pull/3/merge
git -C "$origin_repo" update-ref refs/pull/3/merge "$merge_sha"
git -C "$origin_repo" branch short "$m0_sha"
git -C "$origin_repo" checkout -q main
git -C "$origin_repo" branch -qD long-pr
run_fetch "$ws_moved" main
actual_mb_moved="$(git -C "$ws_moved" merge-base refs/remotes/origin/main HEAD 2>/dev/null || true)"
if [[ "$actual_mb_moved" != "$m0_sha" ]]; then
  fail "expected moved pull ref fetch merge-base $m0_sha, got: ${actual_mb_moved:-<none>}"
fi
if [[ "${#fetches[@]}" -lt 3 ]]; then
  fail "expected more than one deepening round for a merge base 60 commits down, got: ${fetches[*]}"
fi
moved_sha="$(git -C "$ws_moved" rev-parse HEAD)"
moved_base_sha="$(git -C "$ws_moved" rev-parse refs/remotes/origin/main)"
for fetch in "${fetches[@]}"; do
  if [[ "$fetch" == *"$moved_sha"* && ("$fetch" == *"$moved_base_sha"* || "$fetch" == *refs/heads/main*) ]]; then
    fail "expected separate fetches for the tested commit and the base, got: $fetch"
  fi
done

echo 'case: fetch goes on when the first round finds the checkout as deep as it asks for'
run_fetch "$ws_fifty" short
actual_mb_fifty="$(git -C "$ws_fifty" merge-base refs/remotes/origin/short HEAD 2>/dev/null || true)"
if [[ "$actual_mb_fifty" != "$m0_sha" ]]; then
  fail "expected 50-commit checkout fetch merge-base $m0_sha, got: ${actual_mb_fifty:-<none>}"
fi

echo 'case: a later step in the job does not fetch again once the merge base is present'
run_fetch "$ws_moved" main
if [[ "${#fetches[@]}" -ne 0 ]]; then
  fail "expected no fetch when the merge base is present, got: ${fetches[*]}"
fi

expect_fetch_failure() {
  local label="$1" workspace="$2" base_ref="$3" log="$temporary_directory/$1.log"
  run_fetch "$workspace" "$base_ref" >"$log" 2>&1
  if [[ "$fetch_status" -eq 0 ]]; then
    fail "$label: expected the fetch to fail"
  fi
  if [[ "$(<"$log")" != *"::error"*"$base_ref"*"Fix: "*"Not a fix: "* ]]; then
    fail "$label: expected a message with a fix, got: $(<"$log")"
  fi
}

expect_recorded_failure() {
  local label="$1" workspace="$2" base_ref="$3"
  expect_fetch_failure "$label-again" "$workspace" "$base_ref"
  if [[ "${#fetches[@]}" -ne 0 ]]; then
    fail "$label: expected a later step to fail without a fetch, got: ${fetches[*]}"
  fi
  if [[ "$(grep '^::error' "$temporary_directory/$label.log")" != "$(<"$temporary_directory/$label-again.log")" ]]; then
    fail "$label: expected a later step to repeat the message, got: $(<"$temporary_directory/$label-again.log")"
  fi
}

echo 'case: fetch fails once both histories are complete without a common commit, and later steps fail at once'
git -C "$origin_repo" checkout -q --orphan unrelated
git -C "$origin_repo" rm -rqf .
printf 'own\n' >"$origin_repo/own.txt"
git -C "$origin_repo" add -A
git -C "$origin_repo" commit -qm 'U1'
git -C "$origin_repo" checkout -q main
ws_unrelated="$temporary_directory/ws-unrelated"
init_repo "$ws_unrelated"
git -C "$ws_unrelated" remote add origin "file://$origin_repo"
git -C "$ws_unrelated" fetch -q --no-tags --depth=1 origin refs/heads/unrelated:refs/remotes/pull/4/merge
git -C "$ws_unrelated" checkout -q --detach refs/remotes/pull/4/merge
expect_fetch_failure unrelated "$ws_unrelated" main
expect_recorded_failure unrelated "$ws_unrelated" main

echo 'case: fetch stops when a round adds no commits to a checkout that another ref keeps shallow'
ws_third_ref="$temporary_directory/ws-third-ref"
init_repo "$ws_third_ref"
git -C "$ws_third_ref" remote add origin "file://$origin_repo"
git -C "$ws_third_ref" fetch -q --no-tags --depth=1 origin "$merge_sha:refs/remotes/pull/1/merge"
git -C "$ws_third_ref" fetch -q --no-tags --depth=1 origin refs/heads/unrelated:refs/remotes/pull/4/merge
git -C "$ws_third_ref" checkout -q --detach refs/remotes/pull/4/merge
rm -rf -- "$runner_temp/ci-workflows-base-fetch"
expect_fetch_failure third-ref "$ws_third_ref" main
if [[ "${#fetches[@]}" -gt 7 ]]; then
  fail "expected the fetch to stop once the history of main is complete, got: ${fetches[*]}"
fi

echo 'case: a full clone without a common commit fails without a fetch that would make it shallow'
ws_full_unrelated="$temporary_directory/ws-full-unrelated"
git clone -q --branch unrelated "file://$origin_repo" "$ws_full_unrelated"
rm -rf -- "$runner_temp/ci-workflows-base-fetch"
expect_fetch_failure full-unrelated "$ws_full_unrelated" main
if [[ "${#fetches[@]}" -ne 0 || "$(git -C "$ws_full_unrelated" rev-parse --is-shallow-repository)" != "false" ]]; then
  fail "expected a full clone to stay complete, got: ${fetches[*]}"
fi

echo 'case: the stated fix for unrelated histories clears the failure'
git -C "$origin_repo" checkout -q -b recreated main
git -C "$origin_repo" cherry-pick unrelated >/dev/null
git -C "$origin_repo" checkout -q main
ws_recreated="$temporary_directory/ws-recreated"
init_repo "$ws_recreated"
git -C "$ws_recreated" remote add origin "file://$origin_repo"
git -C "$ws_recreated" fetch -q --no-tags --depth=1 origin refs/heads/recreated:refs/remotes/pull/4/merge
git -C "$ws_recreated" checkout -q --detach refs/remotes/pull/4/merge
run_fetch "$ws_recreated" main
if [[ "$fetch_status" -ne 0 ]] || ! git -C "$ws_recreated" merge-base refs/remotes/origin/main HEAD >/dev/null; then
  fail "expected the recreated branch to have a merge base, got exit $fetch_status"
fi

echo 'case: a base branch that cannot be fetched fails once per tested commit'
expect_fetch_failure missing "$ws_unrelated" gone
expect_recorded_failure missing "$ws_unrelated" gone
git -C "$ws_unrelated" commit -q --allow-empty -m 'U2'
expect_fetch_failure missing-new-commit "$ws_unrelated" gone
if [[ "${#fetches[@]}" -eq 0 ]]; then
  fail 'expected a new tested commit to be fetched for again'
fi

echo 'case: fetch on a full clone does not turn the repository shallow'
ws_full="$temporary_directory/ws-full"
git clone -q --branch pr "file://$origin_repo" "$ws_full"
git -C "$ws_full" update-ref -d refs/remotes/origin/main
run_fetch "$ws_full" main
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
run_fetch "$ws_mg" refs/heads/main
actual_mb_mg="$(git -C "$ws_mg" merge-base refs/remotes/origin/main HEAD 2>/dev/null || true)"
if [[ "$actual_mb_mg" != "$m0_sha" ]]; then
  fail "expected merge_group refs/heads/main fetch merge-base $m0_sha, got: ${actual_mb_mg:-<none>}"
fi
run_check "$repo_checked" auto refs/heads/main
expect_arguments 'merge_group refs/heads/main' "[\"--root\",\".\",\"--mode\",\"enforcing\",$for_repository,$against_main]"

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
