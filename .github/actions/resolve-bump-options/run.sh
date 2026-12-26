#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=../_shared/workflow-command.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/workflow-command.sh"

: "${OPTIONS_JSON?}" "${EVENT_NAME:?}" "${GITHUB_OUTPUT:?}"

problems=$(jq -nr --argjson options "$OPTIONS_JSON" '
  {tools: "string", policy: "string", "issue-labels": "string", "output-mode": "string",
   "dry-run": "boolean", osslsigncode: "boolean", "report-failure": "boolean"} as $types
  | if ($options | type) != "object" then "it is not a JSON object"
    else $options | to_entries[]
      | if $types[.key] == null then "unknown key \(.key | @json) (known: \($types | keys | join(", ")))"
        elif .value != null and (.value | type) != $types[.key] then "\(.key) must be a \($types[.key])"
        elif .key == "output-mode" and .value != null and (.value != "digest" and .value != "issue") then "output-mode must be \"digest\" or \"issue\" (got \(.value | @json))"
        else empty end
    end') || problems="it is not valid JSON"
if [[ -n "$problems" ]]; then
  echo "::error::bump-pinned-versions.yml, input options-json: $(escape_data "${problems//$'\n'/; }"). Fix: correct options-json in the workflow that calls this one."
  exit 1
fi
jq -nr --argjson options "$OPTIONS_JSON" --arg event "$EVENT_NAME" '
  $options
  | ((.tools // "") == "" and .["dry-run"] != true) as $full
  | {
      "prepare-options": ({only: .tools, "dry-run", osslsigncode, policy} | tojson),
      "issue-labels": (if (.["issue-labels"] // "") == "" then "recurring" else .["issue-labels"] end),
      "output-mode": (.["output-mode"] // "digest"),
      "full-run": $full,
      report: (.["report-failure"] != false and ($full or $event == "schedule"))
    }
  | to_entries[] | "\(.key)=\(.value)"' >>"$GITHUB_OUTPUT"
