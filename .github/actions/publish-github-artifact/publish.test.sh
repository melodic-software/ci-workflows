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
exit "${FAKE_GH_EXIT:-0}"
SH
chmod +x "$tmp/gh"
export GH_BIN="$tmp/gh"
export FAKE_GH_CALLS="$calls"

: >"$calls"
ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=pr-review-verdict \
  ARTIFACT_BODY_FILE="$body" ARTIFACT_COMMIT=abc123 ARTIFACT_REPOSITORY=o/r \
  bash "$script_dir/publish.sh"
[[ "$(cat "$calls")" == "pr-artifact publish 42 --name pr-review-verdict --body-file $body --commit abc123 -R o/r" ]]

: >"$calls"
ARTIFACT_KIND=issue ARTIFACT_TARGET=99 ARTIFACT_NAME=mutation-survivor-report \
  ARTIFACT_BODY_FILE="$body" ARTIFACT_REPOSITORY=o/r \
  bash "$script_dir/publish.sh"
[[ "$(cat "$calls")" == "issue artifact create 99 --name mutation-survivor-report --body-file $body -R o/r" ]]

: >"$calls"
GH_ARTIFACTS_DISABLED=true ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=v \
  ARTIFACT_BODY_FILE="$body" bash "$script_dir/publish.sh"
[[ -z "$(cat "$calls")" ]]

: >"$calls"
warn_out="$(FAKE_GH_EXIT=1 ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=v \
  ARTIFACT_BODY_FILE="$body" bash "$script_dir/publish.sh")"
[[ "$warn_out" == *"::warning::publish-github-artifact:"* ]]

echo "publish-github-artifact/publish.test.sh: passed"
