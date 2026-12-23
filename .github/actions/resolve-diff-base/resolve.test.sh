#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
resolve_sh="$script_dir/resolve.sh"
tmp_dir="$(mktemp -d)"
trap 'rm -rf -- "$tmp_dir"' EXIT

repo_dir="$tmp_dir/repo"
git init -q -b main "$repo_dir"
git -C "$repo_dir" config user.name "Test User"
git -C "$repo_dir" config user.email "test@example.com"
printf 'one\n' >"$repo_dir/file.txt"
git -C "$repo_dir" add file.txt
git -C "$repo_dir" commit -q -m "base"
base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
printf 'two\n' >"$repo_dir/file.txt"
git -C "$repo_dir" commit -q -am "entry ahead"
ahead_sha="$(git -C "$repo_dir" rev-parse HEAD)"
printf 'three\n' >"$repo_dir/file.txt"
git -C "$repo_dir" commit -q -am "head"
head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

git -C "$repo_dir" checkout -q -b moved "$base_sha"
git -C "$repo_dir" commit -q --allow-empty -m "moved"
moved_sha="$(git -C "$repo_dir" rev-parse HEAD)"

git -C "$repo_dir" checkout -q --orphan unrelated
printf 'other\n' >"$repo_dir/other.txt"
git -C "$repo_dir" add other.txt
git -C "$repo_dir" commit -q -m "unrelated"
unrelated_sha="$(git -C "$repo_dir" rev-parse HEAD)"
git -C "$repo_dir" checkout -q main
git clone -q --depth 1 "file://$repo_dir" "$tmp_dir/shallow"

target_is_at() {
  git -C "$repo_dir" update-ref refs/remotes/origin/main "$1"
}

pass=0
fail=0
out_file="$tmp_dir/github-output"

read_out() {
  local key="$1"
  awk -F= -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$out_file"
}

run_case() {
  local name="$1" expected_rc="$2" expected_ref="$3" expected_mode="$4"
  shift 4
  : >"$out_file"
  local stdout="" rc=0
  stdout="$(cd "${clone:-$repo_dir}" && env -i PATH="$PATH" GITHUB_OUTPUT="$out_file" "$@" bash "$resolve_sh" 2>&1)" || rc=$?
  local got_ref got_mode
  got_ref="$(read_out ref)"
  got_mode="$(read_out mode)"
  if [[ "$rc" != "$expected_rc" ]]; then
    echo "FAIL $name: rc=$rc expected=$expected_rc output=$stdout" >&2
    fail=$((fail + 1))
  elif [[ "$expected_rc" -eq 0 && ("$got_ref" != "$expected_ref" || "$got_mode" != "$expected_mode") ]]; then
    echo "FAIL $name: got ref='$got_ref' mode='$got_mode', expected ref='$expected_ref' mode='$expected_mode'" >&2
    fail=$((fail + 1))
  else
    pass=$((pass + 1))
  fi
}

run_case "pull_request valid main branch" 0 "origin/main" "pull-request" \
  EVENT_NAME=pull_request BASE_REF=main
run_case "pull_request nested branch with refs/heads prefix" 0 "upstream/release/v1.2" "pull-request" \
  EVENT_NAME=pull_request BASE_REF=refs/heads/release/v1.2 REMOTE=upstream
run_case "pull_request_target valid branch" 0 "origin/main" "pull-request" \
  EVENT_NAME=pull_request_target BASE_REF=main
run_case "pull_request rejects flag injection" 1 "" "" \
  EVENT_NAME=pull_request BASE_REF="--exec=evil"
run_case "pull_request rejects leading dash branch" 1 "" "" \
  EVENT_NAME=pull_request BASE_REF="-main"
run_case "pull_request rejects double-dot branch" 1 "" "" \
  EVENT_NAME=pull_request BASE_REF="main..other"
run_case "pull_request rejects whitespace branch" 1 "" "" \
  EVENT_NAME=pull_request BASE_REF="main branch"
run_case "pull_request rejects empty base-ref" 1 "" "" \
  EVENT_NAME=pull_request BASE_REF=""
run_case "rejects invalid remote flag injection" 1 "" "" \
  EVENT_NAME=pull_request BASE_REF=main REMOTE="-origin"
queue=(EVENT_NAME=merge_group BASE_REF=refs/heads/main MERGE_GROUP_BASE_SHA="$ahead_sha")
target_is_at "$base_sha"
run_case "merge_group covers every entry since the target branch" 0 "$base_sha" "merge-group" "${queue[@]}"
target_is_at "$ahead_sha"
run_case "merge_group leaves out an entry that has merged since" 0 "$ahead_sha" "merge-group" "${queue[@]}"
target_is_at "$moved_sha"
run_case "merge_group uses the common commit when the target branch moved elsewhere" 0 "$base_sha" "merge-group" "${queue[@]}"
target_is_at "$head_sha"
run_case "merge_group that is on the target branch covers its own entry" 0 "$ahead_sha" "merge-group" "${queue[@]}"
for unusable in "" not-a-sha "$unrelated_sha" "$head_sha"; do
  run_case "merge_group on the target branch with entry ahead '$unusable' falls back to whole tree" 0 "" "whole-tree" \
    "${queue[@]}" MERGE_GROUP_BASE_SHA="$unusable"
done
target_is_at "$unrelated_sha"
run_case "merge_group without a common commit falls back to whole tree" 0 "" "whole-tree" "${queue[@]}"
target_is_at "$base_sha"
run_case "merge_group with an absent target branch falls back to whole tree" 0 "" "whole-tree" \
  "${queue[@]}" BASE_REF=refs/heads/absent
run_case "merge_group without a target branch falls back to whole tree" 0 "" "whole-tree" \
  "${queue[@]}" BASE_REF=
clone="$tmp_dir/shallow" run_case "merge_group in a shallow clone falls back to whole tree" 0 "" "whole-tree" \
  "${queue[@]}"
run_case "schedule falls back to whole tree" 0 "" "whole-tree" \
  EVENT_NAME=schedule
run_case "workflow_dispatch falls back to whole tree" 0 "" "whole-tree" \
  EVENT_NAME=workflow_dispatch

echo "resolve-diff-base tests: PASS=$pass FAIL=$fail"
[[ "$fail" -eq 0 ]]
