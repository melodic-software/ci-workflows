#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CHECK_SH="$SCRIPT_DIR/check-cached-asset.sh"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

PASS=0
FAIL=0

assert_eq() {
  local expected=$1 actual=$2 label=$3
  if [[ "$expected" == "$actual" ]]; then
    PASS=$((PASS + 1))
  else
    echo "FAIL: $label (expected='$expected', actual='$actual')" >&2
    FAIL=$((FAIL + 1))
  fi
}

ASSET_BODY="release-binary-payload"
ASSET_SHA=$(printf '%s' "$ASSET_BODY" | sha256sum | awk '{print $1}')
ARM64_BODY="arm64-release-binary-payload"
ARM64_SHA=$(printf '%s' "$ARM64_BODY" | sha256sum | awk '{print $1}')
WRONG_SHA="0000000000000000000000000000000000000000000000000000000000000000"

run_case() {
  local label=$1 mode=$2 event=$3 ref=$4 default_branch=$5 exp_hit=$6 exp_restore=$7 exp_save=$8
  local case_dir out_file runner_temp cache_dir bin_dir
  case_dir=$(mktemp -d "$TMP/case.XXXXXX")
  out_file="$case_dir/github-output"
  runner_temp="$case_dir/runner-temp"
  cache_dir="$case_dir/cache"
  mkdir -p "$runner_temp" "$cache_dir"
  : >"$out_file"

  case "$mode" in
    miss) ;;
    asset-hit)
      printf '%s' "$ASSET_BODY" >"$cache_dir/asset"
      ;;
    bin-hit)
      bin_dir="$runner_temp/ci-workflows/bin"
      mkdir -p "$bin_dir"
      printf '#!/usr/bin/env bash\nexit 0\n' >"$bin_dir/demo"
      chmod +x "$bin_dir/demo"
      printf '%s\n' "$ASSET_SHA" >"$bin_dir/.demo.sha256"
      ;;
    *)
      echo "unknown mode: $mode" >&2
      exit 1
      ;;
  esac

  env -u EVENT_NAME -u GITHUB_EVENT_NAME -u GITHUB_REF -u DEFAULT_BRANCH \
    BIN="demo" \
    SHA256="$ASSET_SHA" \
    CACHE_DIR="$cache_dir" \
    RUNNER_TEMP="$runner_temp" \
    RUNNER_OS="Linux" \
    RUNNER_ARCH="X64" \
    GITHUB_OUTPUT="$out_file" \
    EVENT_NAME="$event" \
    GITHUB_REF="$ref" \
    DEFAULT_BRANCH="$default_branch" \
    bash "$CHECK_SH"

  local got_hit got_restore got_save
  got_hit=$(awk -F= '$1=="hit"{print $2}' "$out_file")
  got_restore=$(awk -F= '$1=="should-restore"{print $2}' "$out_file")
  got_save=$(awk -F= '$1=="should-save"{print $2}' "$out_file")
  assert_eq "$exp_hit" "$got_hit" "$label (hit)"
  assert_eq "$exp_restore" "$got_restore" "$label (should-restore)"
  assert_eq "$exp_save" "$got_save" "$label (should-save)"
}

run_case "pull_request miss" miss pull_request refs/pull/42/merge main false true false
run_case "pull_request_target miss" miss pull_request_target refs/heads/main main false false false
run_case "pull_request_review miss" miss pull_request_review refs/heads/main main false false false
run_case "merge_group miss" miss merge_group refs/heads/gh-readonly-queue/main/pr-7-abc main false true false
run_case "schedule default branch miss" miss schedule refs/heads/main main false true true
run_case "schedule empty default branch miss" miss schedule refs/heads/main "" false true true
run_case "push default branch miss" miss push refs/heads/main main false true true
run_case "push non-default branch miss" miss push refs/heads/feature main false false false
run_case "push empty default branch miss" miss push refs/heads/main "" false false false
run_case "workflow_dispatch default branch miss" miss workflow_dispatch refs/heads/main main false true true
run_case "workflow_dispatch non-default branch miss" miss workflow_dispatch refs/heads/feature main false false false
run_case "empty event and default branch miss" miss "" "" "" false false false

run_case "push default branch asset hit" asset-hit push refs/heads/main main true false false
run_case "pull_request asset hit" asset-hit pull_request refs/pull/42/merge main true false false
run_case "schedule bin hit" bin-hit schedule refs/heads/main main true false false
run_case "merge_group bin hit" bin-hit merge_group refs/heads/gh-readonly-queue/main/pr-7-abc main true false false

fallback_dir=$(mktemp -d "$TMP/fallback.XXXXXX")
fallback_out="$fallback_dir/out"
: >"$fallback_out"
env -u EVENT_NAME \
  BIN="demo" \
  SHA256="$ASSET_SHA" \
  CACHE_DIR="$fallback_dir/cache" \
  RUNNER_TEMP="$fallback_dir/temp" \
  GITHUB_OUTPUT="$fallback_out" \
  GITHUB_EVENT_NAME="push" \
  GITHUB_REF="refs/heads/main" \
  DEFAULT_BRANCH="main" \
  bash "$CHECK_SH"
assert_eq "false" "$(awk -F= '$1=="hit"{print $2}' "$fallback_out")" "GITHUB_EVENT_NAME fallback (hit)"
assert_eq "true" "$(awk -F= '$1=="should-restore"{print $2}' "$fallback_out")" "GITHUB_EVENT_NAME fallback (should-restore)"
assert_eq "true" "$(awk -F= '$1=="should-save"{print $2}' "$fallback_out")" "GITHUB_EVENT_NAME fallback (should-save)"

arm_dir=$(mktemp -d "$TMP/arm64.XXXXXX")
mkdir -p "$arm_dir/cache"
printf '%s' "$ARM64_BODY" >"$arm_dir/cache/asset"
arm_out="$arm_dir/out"
: >"$arm_out"
env \
  BIN="demo" \
  SHA256="$WRONG_SHA" \
  SHA256_ARM64="$ARM64_SHA" \
  CACHE_DIR="$arm_dir/cache" \
  RUNNER_TEMP="$arm_dir/temp" \
  RUNNER_OS="Linux" \
  RUNNER_ARCH="ARM64" \
  GITHUB_OUTPUT="$arm_out" \
  EVENT_NAME="push" \
  GITHUB_REF="refs/heads/main" \
  DEFAULT_BRANCH="main" \
  bash "$CHECK_SH"
assert_eq "true" "$(awk -F= '$1=="hit"{print $2}' "$arm_out")" "ARM64 asset hit (hit)"
assert_eq "false" "$(awk -F= '$1=="should-restore"{print $2}' "$arm_out")" "ARM64 asset hit (should-restore)"
assert_eq "false" "$(awk -F= '$1=="should-save"{print $2}' "$arm_out")" "ARM64 asset hit (should-save)"

echo "check-cached-asset tests: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]]
