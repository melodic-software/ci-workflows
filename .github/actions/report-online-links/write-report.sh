#!/usr/bin/env bash
set -euo pipefail

: "${REPORT:?REPORT is required}"
: "${LYCHEE_EXIT:?LYCHEE_EXIT is required}"
: "${MAX_ROWS:?MAX_ROWS is required}"
: "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"

if [[ ! -s "$REPORT" ]]; then
  echo "::error::lychee exited ${LYCHEE_EXIT} without writing a report: see the 'Check links (online)' step log."
  exit 1
fi
if ! jq -e 'type == "object"' "$REPORT" >/dev/null 2>&1; then
  echo "::error::lychee exited ${LYCHEE_EXIT} and its report is not JSON: see the 'Check links (online)' step log."
  exit 1
fi
jq -r --argjson max "$MAX_ROWS" '
  # A code span whose fence is longer than any backtick run inside it.
  def code: ([scan("`+") | length] | max // 0) as $n
    | ("`" * ($n + 1)) as $fence
    | if $n > 0 then "\($fence) \(.) \($fence)" else "\($fence)\(.)\($fence)" end;
  def rows($map):
    [$map | to_entries | sort_by(.key)[] | .key as $input
      | .value | sort_by(.url)[]
      | "* [\(.status.code // .status.text)] <\(.url)> in \($input | code)"
        + (if .span then " at \(.span.line)" + (if .span.column then ":\(.span.column)" else "" end) else "" end)
        + " | \(.status.details // .status.text | gsub("[\r\n]+"; " "))"];
  def section($title; $map):
    rows($map)
    | if length == 0 then empty
      else "\n## \($title)\n\n" + (.[:$max] | join("\n"))
        + (if length > $max then "\n* +\(length - $max) more" else "" end)
      end;
  "# Online link check\n",
  "| Total | OK | Broken | Timeouts | Excluded |",
  "| --- | --- | --- | --- | --- |",
  "| \(.total) | \(.successful) | \(.errors) | \(.timeouts) | \(.excludes) |",
  section("Broken links (fail the run)"; .error_map),
  section("Timeouts"; .timeout_map),
  section("Accepted 429 and 5xx responses (do not fail the run)";
    .success_map
    | map_values(map(select(.status.code == 429
        or (.status.code >= 500 and .status.code <= 599))))
    | with_entries(select(.value | length > 0)))
' "$REPORT" >>"$GITHUB_STEP_SUMMARY"
if ! jq -e '.total > 0' "$REPORT" >/dev/null; then
  echo "::error::No links were found. This usually indicates a configuration error."
  exit 1
fi
if [[ "$LYCHEE_EXIT" != 0 ]]; then
  if jq -e '.errors == 0 and .timeouts > 0' "$REPORT" >/dev/null; then
    echo "::error::lychee exited ${LYCHEE_EXIT}: timeouts failed the run: the config does not set accept_timeouts."
  else
    echo "::error::lychee exited ${LYCHEE_EXIT}: see the broken links in the job summary."
  fi
  exit 1
fi
