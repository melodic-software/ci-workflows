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

shared="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../_shared" && pwd)"
release="https://github.com/opengrep/opengrep/releases/download/v$VERSION"
URL="$release/opengrep_linux_x86" \
  URL_ARM64="$release/opengrep_linux_aarch64" \
  BIN=opengrep \
  bash "$shared/install-release.sh"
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
jq -r -L "$shared" --rawfile tracked "$work/tracked" --arg version "$VERSION" --arg commit "$GITHUB_SHA" --arg prefix "${prefix//\//.}" '
  include "findings";
  def rank($order): . as $value | $order | index($value) // length;
  (.results
    | map({
        severity: .extra.severity,
        confidence: (.extra.metadata.confidence // "-"),
        rule: (.check_id | ltrimstr($prefix)),
        path,
        line: .start.line
      })
    | sort_by(
        (.severity | rank(["ERROR", "WARNING", "INFO"])),
        (.confidence | rank(["HIGH", "MEDIUM", "LOW"])),
        .rule, .path, .line)
    | map([.severity, .confidence, (.rule | code), place($commit; .path; .line)])
  ) as $findings
  | ([.errors[].path // empty] | unique) as $partial
  | (($tracked | split("\u0000") | map(select(. != ""))) - .paths.scanned | length) as $unread
  | "### Security bugs in the code\n",
    "Opengrep \($version) read \(.paths.scanned | length | plural(.; "file"; "files")) and found \(
      if $findings == [] then "no possible bugs"
      else $findings | length | plural(.; "possible bug"; "possible bugs") end
    ). Findings do not fail this run.\n",
    if $unread == 0 then empty else
      "\($unread | plural(.; "tracked file was"; "tracked files were")) not read. By default Opengrep leaves out tests, dependencies, build output and files over 1 MB.\n"
    end,
    if $findings == [] then empty else
      "For a false alarm, add a `nosemgrep: <rule>` comment to the line.\n",
      "| Severity | Confidence | Rule | Place |",
      "| --- | --- | --- | --- |",
      ($findings | rows(200)),
      ""
    end,
    if $partial == [] then empty else
      "\($partial | length | plural(.; "file"; "files")) could only be read in part:\n",
      "| File |",
      "| --- |",
      ($partial | map([code]) | rows(50)),
      ""
    end
' "$report" >>"$GITHUB_STEP_SUMMARY"
jq -r '"Opengrep read \(.paths.scanned | length) file(s) and found \(.results | length) possible bug(s). The job summary lists them."' "$report"
