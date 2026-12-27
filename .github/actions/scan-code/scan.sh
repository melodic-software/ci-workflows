#!/usr/bin/env bash
set -euo pipefail

: "${VERSION:?VERSION is required}"
: "${SHA256:?SHA256 is required}"
: "${SHA256_ARM64:?SHA256_ARM64 is required}"
: "${RULES_COMMIT:?RULES_COMMIT is required}"
: "${RULES_SHA256:?RULES_SHA256 is required}"
: "${TIME_LIMIT:?TIME_LIMIT is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_WORKSPACE:?GITHUB_WORKSPACE is required}"
: "${GITHUB_SHA:?GITHUB_SHA is required}"
: "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"
export GIT_TERMINAL_PROMPT=0
RULES_URL="${RULES_URL:-https://github.com/semgrep/semgrep-rules}"

rule_files=(
  LICENSE
  ':(glob)**/security/**/*.yaml'
  ':(exclude,glob)**/*.test.yaml'
  ':(exclude)generic/nginx'
  ':(exclude)generic/secrets'
  ':(exclude)yaml/github-actions/security/github-actions-mutable-action-tag.yaml'
)

fail() {
  echo "::error::scan-code: $*"
  exit 1
}

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
release="https://github.com/opengrep/opengrep/releases/download/v$VERSION"
URL="$release/opengrep_linux_x86" \
  URL_ARM64="$release/opengrep_linux_aarch64" \
  BIN=opengrep \
  bash "$here/../_shared/install-release.sh"
opengrep="${RUNNER_TEMP%/}/ci-workflows/bin/opengrep"

work="$(mktemp -d "${RUNNER_TEMP%/}/scan-code.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT

git init -q "$work/source"
fetch=(timeout 120 git -C "$work/source" fetch -q --depth 1 "$RULES_URL" "$RULES_COMMIT")
"${fetch[@]}" || "${fetch[@]}" || "${fetch[@]}" ||
  fail "commit $RULES_COMMIT of $RULES_URL could not be downloaded in 3 tries."
git -C "$work/source" -c tar.umask=0022 archive --format=tar --output="$work/rules.tar" \
  FETCH_HEAD -- "${rule_files[@]}"
printf '%s  %s\n' "$RULES_SHA256" "$work/rules.tar" | sha256sum --check --quiet - ||
  fail "the rules at commit $RULES_COMMIT do not match rules-sha256."
mkdir -- "$work/rules"
tar -xf "$work/rules.tar" -C "$work/rules"

report="$work/report.json"
status=0
(
  cd -- "$GITHUB_WORKSPACE"
  timeout --kill-after=10s "$TIME_LIMIT" "$opengrep" scan --config "$work/rules" \
    --json --output "$report" --quiet .
) >/dev/null 2>&1 || status=$?
((status == 0)) ||
  fail "Opengrep exited $status before it finished (124: it ran longer than $TIME_LIMIT). Its output can quote code, so it is not shown; run the same scan in a local clone to see it."
jq -e '[.results, .errors, .paths.scanned] | all(type == "array")' "$report" >/dev/null 2>&1 ||
  fail 'Opengrep left no usable report.'
jq -e '.paths.scanned | length > 0' "$report" >/dev/null ||
  fail 'Opengrep read no file, so the scan proves nothing. Check the checkout and .semgrepignore.'

git -C "$GITHUB_WORKSPACE" ls-files -z >"$work/tracked"

prefix="${work#/}/rules/"
if [[ -n "${TRIAGE_REPORT:-}" ]]; then
  digest=$(jq -c --arg prefix "${prefix//\//.}" \
    '[.results[] | [(.check_id | ltrimstr($prefix)), .path, .start.line]] | sort' \
    "$report" 2>/dev/null | sha256sum)
  jq -c --arg fingerprint "${digest%% *}" -f "$here/triage.jq" "$report" >"$TRIAGE_REPORT" 2>/dev/null ||
    fail 'Could not prepare the code-free triage report.'
fi
jq -r -f "$here/summary.jq" --rawfile tracked "$work/tracked" --arg version "$VERSION" --arg commit "$GITHUB_SHA" --arg prefix "${prefix//\//.}" "$report" >>"$GITHUB_STEP_SUMMARY"
jq -r '"Opengrep read \(.paths.scanned | length) file(s) and found \(.results | length) possible bug(s). The job summary lists them."' "$report"
