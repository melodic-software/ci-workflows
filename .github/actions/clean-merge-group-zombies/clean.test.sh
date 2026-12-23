#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
clean_sh="$script_dir/clean.sh"
tmp_dir="$(mktemp -d)"
trap 'rm -rf -- "$tmp_dir"' EXIT

shim_bin="$tmp_dir/bin"
mkdir -p "$shim_bin"
cancel_log="$tmp_dir/cancels.log"
out_file="$tmp_dir/github-output"

cat >"$shim_bin/gh" <<'SHIM'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "api" && "${2:-}" == "graphql" ]]; then
  if [[ -n "${MOCK_GRAPHQL_FAIL:-}" ]]; then
    exit 1
  fi
  printf '%s\n' "${MOCK_QUEUE_JSON:-}"
  if [[ -n "${MOCK_QUEUE_PAGE_2_JSON:-}" && "$*" == *--paginate* && "$*" == *'after: $endCursor'* && "$*" == *hasNextPage* ]]; then
    printf '%s\n' "$MOCK_QUEUE_PAGE_2_JSON"
  fi
  exit 0
fi
if [[ "${1:-}" == "api" && "${2:-}" == "--method" && "${3:-}" == "POST" ]]; then
  printf '%s\n' "${4:-}" >>"$CANCEL_LOG"
  exit 0
fi
if [[ "${1:-}" == "api" && "${2:-}" == "--paginate" ]]; then
  if [[ -n "${MOCK_LIST_FAIL:-}" ]]; then
    exit 1
  fi
  endpoint="${3:-}"
  empty_runs='{"workflow_runs":[]}'
  case "$endpoint" in
    *status=queued*) printf '%s\n' "${MOCK_QUEUED_JSON:-$empty_runs}" ;;
    *status=in_progress*) printf '%s\n' "${MOCK_IN_PROGRESS_JSON:-$empty_runs}" ;;
    *) printf '%s\n' "$empty_runs" ;;
  esac
  exit 0
fi
exit 1
SHIM
chmod +x "$shim_bin/gh"

pass=0
fail=0

assert_eq() {
  local expected="$1" actual="$2" label="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass=$((pass + 1))
  else
    echo "FAIL $label: expected='$expected' actual='$actual'" >&2
    fail=$((fail + 1))
  fi
}

active_sha="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
current_sha="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
zombie_sha="cccccccccccccccccccccccccccccccccccccccc"
young_sha="dddddddddddddddddddddddddddddddddddddddd"

queue_json="$(jq -cn --arg sha "$active_sha" '{data:{repository:{mergeQueue:{entries:{nodes:[{headCommit:{oid:$sha}}]}}}}}')"
queued_json="$(jq -cn --arg a "$active_sha" --arg z "$zombie_sha" --arg y "$young_sha" '{
  workflow_runs: [
    {id: 101, status: "queued", head_branch: "gh-readonly-queue/main/pr-1-a", head_sha: $a, created_at: "2026-01-01T00:00:00Z"},
    {id: 102, status: "queued", head_branch: "gh-readonly-queue/main/pr-2-c", head_sha: $z, created_at: "2026-01-01T00:00:00Z"},
    {id: 103, status: "queued", head_branch: "gh-readonly-queue/main/pr-3-d", head_sha: $y, created_at: "2026-01-01T00:00:55Z"},
    {id: 104, status: "queued", head_branch: "gh-readonly-queue/release/pr-4-c", head_sha: $z, created_at: "2026-01-01T00:00:00Z"}
  ]
}')"
in_prog_json="$(jq -cn --arg c "$current_sha" --arg z "$zombie_sha" '{
  workflow_runs: [
    {id: 201, status: "in_progress", head_branch: "gh-readonly-queue/main/pr-5-b", head_sha: $c, created_at: "2026-01-01T00:00:00Z"},
    {id: 202, status: "in_progress", head_branch: "gh-readonly-queue/main/pr-6-c", head_sha: $z, created_at: "2026-01-01T00:00:10Z"}
  ]
}')"

: >"$cancel_log"
: >"$out_file"
PATH="$shim_bin:$PATH" CANCEL_LOG="$cancel_log" GITHUB_OUTPUT="$out_file" \
  GITHUB_REPOSITORY="acme/demo" BASE_BRANCH="refs/heads/main" TARGET_WORKFLOW="pr-require-checks.yml" \
  CURRENT_HEAD_SHA="$current_sha" MIN_AGE_SECONDS="20" NOW_EPOCH="1767225660" \
  MOCK_QUEUE_JSON="$queue_json" MOCK_QUEUED_JSON="$queued_json" MOCK_IN_PROGRESS_JSON="$in_prog_json" \
  bash "$clean_sh" >/dev/null
assert_eq "reaped-count=2" "$(cat "$out_file")" "reaps only old superseded runs on target base branch"
assert_eq "$(printf 'repos/acme/demo/actions/runs/102/cancel\nrepos/acme/demo/actions/runs/202/cancel')" "$(cat "$cancel_log")" "cancels expected zombie run ids"

: >"$cancel_log"
: >"$out_file"
PATH="$shim_bin:$PATH" CANCEL_LOG="$cancel_log" GITHUB_OUTPUT="$out_file" \
  GITHUB_REPOSITORY="acme/demo" BASE_BRANCH="main" TARGET_WORKFLOW="pr-require-checks.yaml" \
  CURRENT_HEAD_SHA="" MIN_AGE_SECONDS="20" NOW_EPOCH="1767225660" MOCK_GRAPHQL_FAIL="1" \
  bash "$clean_sh" >/dev/null
assert_eq "reaped-count=0" "$(cat "$out_file")" "handles transient graphql failure gracefully"

clean_out="$(PATH="$shim_bin:$PATH" CANCEL_LOG="$cancel_log" GITHUB_OUTPUT="$out_file" \
  GITHUB_REPOSITORY="acme/demo" BASE_BRANCH="main" TARGET_WORKFLOW="pr-require-checks.yml" \
  CURRENT_HEAD_SHA="" MIN_AGE_SECONDS="20" NOW_EPOCH="1767225660" MOCK_QUEUE_JSON="$queue_json" \
  bash "$clean_sh")"
assert_eq "Cleaned 0 superseded merge_group run(s) for pr-require-checks.yml." "$clean_out" "reports a run without superseded runs"
assert_eq "$(printf 'reaped-count=0\nreaped-count=0')" "$(cat "$out_file")" "writes one zero count without superseded runs"
assert_eq "" "$(cat "$cancel_log")" "cancels nothing without superseded runs"

later_queue_json="$(jq -cn --arg sha "$zombie_sha" '{data:{repository:{mergeQueue:{entries:{nodes:[{headCommit:{oid:$sha}}]}}}}}')"
: >"$cancel_log"
PATH="$shim_bin:$PATH" CANCEL_LOG="$cancel_log" GITHUB_OUTPUT="$out_file" \
  GITHUB_REPOSITORY="acme/demo" BASE_BRANCH="main" TARGET_WORKFLOW="pr-require-checks.yml" \
  CURRENT_HEAD_SHA="" MIN_AGE_SECONDS="20" NOW_EPOCH="1767225660" \
  MOCK_QUEUE_JSON="$queue_json" MOCK_QUEUE_PAGE_2_JSON="$later_queue_json" MOCK_QUEUED_JSON="$queued_json" \
  bash "$clean_sh" >/dev/null
assert_eq "" "$(cat "$cancel_log")" "keeps runs of entries on a later merge queue page"

for bad_case in \
  "acme/demo|../evil.yml|main|$current_sha|20" \
  "acme/demo|pr-checks.sh|main|$current_sha|20" \
  "acme/demo|pr-checks.yml?a=1|main|$current_sha|20" \
  "acme/demo|pr-checks.yml|main|not-a-sha|20" \
  "acme/demo|pr-checks.yml|main|AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA|20" \
  "acme/demo|pr-checks.yml||$current_sha|20" \
  "acme/demo|pr-checks.yml|main branch|$current_sha|20" \
  "acme/demo|pr-checks.yml|main|$current_sha|-5" \
  "invalid-repo|pr-checks.yml|main|$current_sha|20"; do
  IFS='|' read -r r wf br sha age <<<"$bad_case"
  if PATH="$shim_bin:$PATH" CANCEL_LOG="$cancel_log" GITHUB_OUTPUT="$out_file" \
    GITHUB_REPOSITORY="$r" TARGET_WORKFLOW="$wf" BASE_BRANCH="$br" CURRENT_HEAD_SHA="$sha" MIN_AGE_SECONDS="$age" \
    bash "$clean_sh" >/dev/null 2>&1; then
    echo "FAIL invalid input should fail closed: $bad_case" >&2
    fail=$((fail + 1))
  else
    pass=$((pass + 1))
  fi
done

echo "clean-merge-group-zombies tests: PASS=$pass FAIL=$fail"
[[ "$fail" -eq 0 ]]
