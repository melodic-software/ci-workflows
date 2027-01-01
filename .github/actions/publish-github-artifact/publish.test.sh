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
if [[ "${1:-} ${2:-}" == "pr-artifact edit" ]]; then
  [[ "${FAKE_GH_EDIT_EXIT:-0}" == 0 ]] || echo "edit refused"
  exit "${FAKE_GH_EDIT_EXIT:-0}"
fi
if [[ "${1:-}" == "api" ]]; then
  printf 'HTTP/2.0 403 Forbidden\r\nDate: today\r\nX-Accepted-Github-Permissions: contents=write,pull_requests=write\r\n\r\n'
  [[ "${FAKE_GH_API_EXIT:-0}" == 0 ]] || echo "gh: Resource not accessible by integration (HTTP 403)" >&2
  exit "${FAKE_GH_API_EXIT:-0}"
fi
[[ "${FAKE_GH_EXIT:-0}" == 0 ]] || echo "publish refused"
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
ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=evidence ARTIFACT_BODY_FILE="$body" \
  ARTIFACT_UNASSOCIATED=true bash "$script_dir/publish.sh"
[[ "$(cat "$calls")" == "pr-artifact publish 42 --name evidence --body-file $body --commit " ]]

: >"$calls"
ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=evidence ARTIFACT_BODY_FILE="$body" \
  ARTIFACT_UNASSOCIATED=true ARTIFACT_COMMIT=abc123 ARTIFACT_REPOSITORY=o/r \
  ARTIFACT_ATTACH=$'/m/1.webm\n/m/2.png\n' bash "$script_dir/publish.sh"
expected_attach="pr-artifact publish 42 --name evidence --body-file $body --attach /m/1.webm --attach /m/2.png --commit  -R o/r"
[[ "$(cat "$calls")" == "$expected_attach"$'\npr-artifact edit 42 evidence --commit abc123 -R o/r' ]]

: >"$calls"
: >"$tmp/output"
unlinked="$(FAKE_GH_EDIT_EXIT=1 ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=evidence \
  ARTIFACT_BODY_FILE="$body" ARTIFACT_UNASSOCIATED=true ARTIFACT_COMMIT=abc123 \
  GITHUB_OUTPUT="$tmp/output" bash "$script_dir/publish.sh")"
[[ "$unlinked" == "::warning::publish-github-artifact: pr artifact evidence is published, but without its commit abc123: edit refused" ]]
[[ "$(cat "$tmp/output")" == "published=true" ]]

printf 'video' >"$tmp/1.webm"
refuse() {
  : >"$calls"
  FAKE_GH_EXIT=1 FAKE_GH_API_EXIT="$1" ARTIFACT_KIND=pr ARTIFACT_TARGET=42 ARTIFACT_NAME=evidence \
    ARTIFACT_BODY_FILE="$body" ARTIFACT_UNASSOCIATED=true ARTIFACT_COMMIT=abc123 ARTIFACT_REPOSITORY=o/r \
    ARTIFACT_ATTACH="$tmp/1.webm" bash "$script_dir/publish.sh"
}
refuse 1 >"$tmp/refused"
refused="$(cat "$tmp/refused")"
[[ "$refused" == "::warning::publish-github-artifact: pr artifact evidence failed: publish refused"* ]]
[[ "$refused" == *"gh: Resource not accessible by integration (HTTP 403)"* ]]
[[ "$refused" == *"X-Accepted-Github-Permissions: contents=write,pull_requests=write"* ]]
[[ "$refused" != *"Date:"* && "$refused" != *$'\n'* ]]
grep -qxF "api --include --silent --method POST repos/o/r/pulls/42/artifacts/attachment-uploads -f name=1.webm -F size=5 -f content_type=video/webm" "$calls"
if grep -q 'pr-artifact edit' "$calls"; then
  echo "a refused artifact must not get a commit" >&2
  exit 1
fi
refuse 0 >"$tmp/refused"
grep -qF 'GitHub allows the upload of 1.webm when asked again' "$tmp/refused"

: >"$calls"
status=0
ARTIFACT_KIND=issue ARTIFACT_TARGET=42 ARTIFACT_NAME=evidence ARTIFACT_BODY_FILE="$body" \
  ARTIFACT_ATTACH="$tmp/1.webm" bash "$script_dir/publish.sh" 2>/dev/null || status=$?
[[ "$status" == 2 && -z "$(cat "$calls")" ]]

: >"$calls"
ARTIFACT_KIND=issue ARTIFACT_TARGET=99 ARTIFACT_NAME=mutation-survivor-report \
  ARTIFACT_BODY_FILE="$body" ARTIFACT_TYPE=plan ARTIFACT_REPOSITORY=o/r \
  bash "$script_dir/publish.sh"
expected_create=$'issue artifact list 99 --json number,name,creator -R o/r\n'"issue artifact create 99 --name mutation-survivor-report --body-file $body --type plan -R o/r"
[[ "$(cat "$calls")" == "$expected_create" ]]

: >"$calls"
FAKE_ISSUE_ARTIFACTS_JSON='[{"number":2,"name":"other","creator":{"login":"melodic-automation-lanes[bot]"}},{"number":5,"name":"mutation-survivor-report","creator":{"login":"melodic-automation-lanes[bot]"}},{"number":9,"name":"mutation-survivor-report","creator":{"login":"melodic-automation-lanes[bot]"}}]' \
  ARTIFACT_KIND=issue ARTIFACT_TARGET=99 ARTIFACT_NAME=mutation-survivor-report \
  ARTIFACT_BODY_FILE="$body" ARTIFACT_TYPE=plan ARTIFACT_REPOSITORY=o/r \
  bash "$script_dir/publish.sh"
expected_edit=$'issue artifact list 99 --json number,name,creator -R o/r\n'"issue artifact edit 99 9 --body-file $body -R o/r"
[[ "$(cat "$calls")" == "$expected_edit" ]]

: >"$calls"
FAKE_ISSUE_ARTIFACTS_JSON='[{"number":7,"name":"explore.md","creator":{"login":"human-user"}}]' \
  ARTIFACT_KIND=issue ARTIFACT_TARGET=99 ARTIFACT_NAME=explore.md \
  ARTIFACT_BODY_FILE="$body" ARTIFACT_TYPE=generic ARTIFACT_REPOSITORY=o/r \
  bash "$script_dir/publish.sh"
expected_create_new=$'issue artifact list 99 --json number,name,creator -R o/r\n'"issue artifact create 99 --name explore.md --body-file $body --type generic -R o/r"
[[ "$(cat "$calls")" == "$expected_create_new" ]]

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

: >"$calls"
status=0
ARTIFACT_KIND=pr ARTIFACT_TARGET=0 ARTIFACT_NAME=v ARTIFACT_BODY_FILE="$body" \
  bash "$script_dir/publish.sh" 2>/dev/null || status=$?
[[ "$status" == 2 && -z "$(cat "$calls")" ]]

src="$tmp/gh-pr-artifact"
printf '#!/usr/bin/env bash\necho ok\n' >"$src"
sha="$(sha256sum "$src" | awk '{print $1}')"

EXT_REPO='github/gh-pr-artifact' \
  EXT_VERSION='0.5.1' \
  EXT_ASSET='linux-amd64' \
  EXT_SHA256="$sha" \
  EXT_SOURCE_BIN="$src" \
  GH_EXTENSIONS_DIR="$tmp/exts" \
  bash "$script_dir/install-gh-extension.sh"

[[ -x "$tmp/exts/gh-pr-artifact/gh-pr-artifact" ]]
grep -qxF 'owner: github' "$tmp/exts/gh-pr-artifact/manifest.yml"
grep -qxF 'tag: v0.5.1' "$tmp/exts/gh-pr-artifact/manifest.yml"
grep -qxF 'ispinned: true' "$tmp/exts/gh-pr-artifact/manifest.yml"

if EXT_REPO='github/gh-pr-artifact' \
  EXT_VERSION='0.5.1' \
  EXT_ASSET='linux-amd64' \
  EXT_SHA256='0000000000000000000000000000000000000000000000000000000000000000' \
  EXT_SOURCE_BIN="$src" \
  GH_EXTENSIONS_DIR="$tmp/exts-bad" \
  bash "$script_dir/install-gh-extension.sh" 2>/dev/null; then
  echo "expected checksum mismatch to fail" >&2
  exit 1
fi
[[ ! -e "$tmp/exts-bad/gh-pr-artifact/gh-pr-artifact" ]]

echo "publish-github-artifact/publish.test.sh: passed"
