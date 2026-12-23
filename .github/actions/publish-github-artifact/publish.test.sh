#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

calls="$tmp/calls.log"
body="$tmp/body.md"
printf '# Report\n' >"$body"

cat >"$tmp/gh" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_GH_CALLS"
if [[ "${1:-}" == "issue" && "${2:-}" == "artifact" && "${3:-}" == "list" ]]; then
  printf '%s\n' "${FAKE_ISSUE_ARTIFACTS_JSON:-[]}"
  exit "${FAKE_GH_LIST_EXIT:-0}"
fi
exit "${FAKE_GH_EXIT:-0}"
SH
chmod +x "$tmp/gh"
export GH_BIN="$tmp/gh"
export FAKE_GH_CALLS="$calls"

: >"$calls"
ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=pr-review-verdict \
  ARTIFACT_BODY_FILE="$body" ARTIFACT_TYPE=embedded_html ARTIFACT_COMMIT=abc123 ARTIFACT_REPOSITORY=o/r \
  bash "$script_dir/publish.sh"
[[ "$(cat "$calls")" == "pr-artifact publish 42 --name pr-review-verdict --body-file $body --type embedded_html --commit abc123 -R o/r" ]]

: >"$calls"
ARTIFACT_KIND=issue ARTIFACT_TARGET=99 ARTIFACT_NAME=mutation-survivor-report \
  ARTIFACT_BODY_FILE="$body" ARTIFACT_TYPE=plan ARTIFACT_REPOSITORY=o/r \
  bash "$script_dir/publish.sh"
expected_create=$'issue artifact list 99 --json number,name -R o/r\n'"issue artifact create 99 --name mutation-survivor-report --body-file $body --type plan -R o/r"
[[ "$(cat "$calls")" == "$expected_create" ]]

: >"$calls"
FAKE_ISSUE_ARTIFACTS_JSON='[{"number":2,"name":"other"},{"number":5,"name":"mutation-survivor-report"},{"number":9,"name":"mutation-survivor-report"}]' \
  ARTIFACT_KIND=issue ARTIFACT_TARGET=99 ARTIFACT_NAME=mutation-survivor-report \
  ARTIFACT_BODY_FILE="$body" ARTIFACT_TYPE=plan ARTIFACT_REPOSITORY=o/r \
  bash "$script_dir/publish.sh"
expected_edit=$'issue artifact list 99 --json number,name -R o/r\n'"issue artifact edit 99 9 --body-file $body -R o/r"
[[ "$(cat "$calls")" == "$expected_edit" ]]

: >"$calls"
GH_ARTIFACTS_DISABLED=true ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=v \
  ARTIFACT_BODY_FILE="$body" bash "$script_dir/publish.sh"
[[ -z "$(cat "$calls")" ]]

: >"$calls"
warn_out="$(FAKE_GH_EXIT=1 ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=v \
  ARTIFACT_BODY_FILE="$body" bash "$script_dir/publish.sh")"
[[ "$warn_out" == *"::warning::publish-github-artifact:"* ]]

if ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=v ARTIFACT_TYPE=plan \
  ARTIFACT_BODY_FILE="$body" bash "$script_dir/publish.sh" 2>/dev/null; then
  echo "expected invalid PR artifact type 'plan' to fail" >&2
  exit 1
fi

status=0
ARTIFACT_KIND=pr ARTIFACT_TARGET=0 ARTIFACT_NAME=v ARTIFACT_BODY_FILE="$body" \
  bash "$script_dir/publish.sh" 2>/dev/null || status=$?
if [[ "$status" -ne 2 ]]; then
  echo "expected target 0 to exit 2, got $status" >&2
  exit 1
fi

echo "publish-github-artifact/publish.test.sh: passed"
