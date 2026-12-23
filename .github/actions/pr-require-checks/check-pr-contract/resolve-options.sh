#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

options_json="${OPTIONS_JSON:-}"
if [[ -z "$options_json" ]]; then
  options_json='{}'
fi

escape_annotation() {
  local text="$1"
  text="${text//'%'/%25}"
  text="${text//$'\r'/%0D}"
  text="${text//$'\n'/%0A}"
  printf '%s' "$text"
}

reject() {
  local problem="$1" fix="$2"
  echo "::error::check-pr-contract: $(escape_annotation "$problem"). Fix: $(escape_annotation "$fix"). Not a fix: removing this check."
  exit 1
}

if ! jq -e 'type == "object"' <<<"$options_json" >/dev/null 2>&1; then
  reject "this step's options-json must be a JSON object" 'pass a JSON object in the calling workflow, such as {"linkage-mode":"enforce"}'
fi

supported_options='["draft","exempt-authors","enforce-hold-label","allow-forks","hold-label","types","require-scope","do-not-merge-label","linkage-label","linkage-mode","issue-ref-pattern","pr-template-path","rate-limit-wait-seconds"]'
unknown_keys="$(jq -r --argjson supported "$supported_options" 'keys - $supported | join(", ")' <<<"$options_json")"
if [[ -n "$unknown_keys" ]]; then
  reject "this step's options-json contains unsupported key(s): ${unknown_keys}" "use only $(jq -r 'join(", ")' <<<"$supported_options")"
fi

validate_base_ref() {
  local raw="$1" branch segment
  branch="${raw#refs/heads/}"
  if [[ -z "$branch" || "$branch" == "@" || "$branch" == *".."* || "$branch" == *"@{"* ]]; then
    return 1
  fi
  if [[ "$branch" =~ [[:space:][:cntrl:]~^:?*\[\\] ]]; then
    return 1
  fi
  IFS='/' read -r -a segments <<<"$branch"
  for segment in "${segments[@]}"; do
    if [[ -z "$segment" || "$segment" == .* || "$segment" == *. || "$segment" == *.lock ]]; then
      return 1
    fi
  done
  printf '%s' "$branch"
}

validate_config_path() {
  local raw="$1" segment
  if [[ -z "$raw" || "$raw" == /* || "$raw" == */ || "$raw" =~ [[:cntrl:]] ]]; then
    return 1
  fi
  IFS='/' read -r -a segments <<<"$raw"
  for segment in "${segments[@]}"; do
    if [[ -z "$segment" || "$segment" == "." || "$segment" == ".." ]]; then
      return 1
    fi
  done
  printf '%s' "$raw"
}

# shellcheck disable=SC2016 # Single-quoted jq filter references jq variables ($c, $k, $unknown).
translate_pr_contract_jq='
if (.checks != null) and (.checks | type != "object") then
  error("checks must be a JSON object")
elif (.checks.prContract == null) then
  {}
elif (.checks.prContract | type != "object") then
  error("checks.prContract must be a JSON object")
else
  .checks.prContract as $c |
  [
    "draft",
    "exemptAuthors",
    "enforceHoldLabel",
    "allowForks",
    "holdLabel",
    "types",
    "requireScope",
    "doNotMergeLabel",
    "linkageLabel",
    "linkageMode",
    "issueRefPattern",
    "prTemplatePath",
    "rateLimitWaitSeconds"
  ] as $supported |
  ($c | keys - $supported) as $unknown |
  if ($unknown | length) > 0 then
    error("checks.prContract contains unsupported key(s): " + ($unknown | join(", ")) + "; supported keys: " + ($supported | join(", ")))
  else
    def non_empty_str($k):
      if ($c | has($k)) then
        if ($c[$k] | type == "string") and ($c[$k] | length > 0) then $c[$k]
        else error("checks.prContract." + $k + " must be a non-empty string")
        end
      else null end;
    def bool_val($k):
      if ($c | has($k)) then
        if ($c[$k] | type == "boolean") then $c[$k]
        else error("checks.prContract." + $k + " must be a boolean")
        end
      else null end;
    def str_array_csv($k):
      if ($c | has($k)) then
        if ($c[$k] | type == "array") and ([$c[$k][] | (type == "string") and (length > 0)] | all) then
          ($c[$k] | join(","))
        else error("checks.prContract." + $k + " must be an array of non-empty strings")
        end
      else null end;
    def enum_val($k; $allowed):
      if ($c | has($k)) then
        if ($c[$k] | type == "string") and ($allowed | index($c[$k]) != null) then $c[$k]
        else error("checks.prContract." + $k + " must be one of " + ($allowed | join(", ")))
        end
      else null end;
    def rate_wait:
      if ($c | has("rateLimitWaitSeconds")) then
        if ($c.rateLimitWaitSeconds | type == "number") and (($c.rateLimitWaitSeconds | floor) == $c.rateLimitWaitSeconds) and ($c.rateLimitWaitSeconds >= 0) and ($c.rateLimitWaitSeconds <= 3600) then
          $c.rateLimitWaitSeconds
        else error("checks.prContract.rateLimitWaitSeconds must be an integer from 0 to 3600")
        end
      else null end;
    {
      "draft": enum_val("draft"; ["allow", "refuse"]),
      "exempt-authors": str_array_csv("exemptAuthors"),
      "enforce-hold-label": bool_val("enforceHoldLabel"),
      "allow-forks": bool_val("allowForks"),
      "hold-label": non_empty_str("holdLabel"),
      "types": str_array_csv("types"),
      "require-scope": bool_val("requireScope"),
      "do-not-merge-label": non_empty_str("doNotMergeLabel"),
      "linkage-label": non_empty_str("linkageLabel"),
      "linkage-mode": enum_val("linkageMode"; ["advisory", "enforce"]),
      "issue-ref-pattern": non_empty_str("issueRefPattern"),
      "pr-template-path": non_empty_str("prTemplatePath"),
      "rate-limit-wait-seconds": rate_wait
    } | with_entries(select(.value != null))
  end
end
'

config_options_json='{}'
skip_remote="${SKIP_REMOTE_CONFIG:-}"
if [[ -z "$skip_remote" || "$skip_remote" == false || "$skip_remote" == 0 ]] &&
  [[ -n "${REPOSITORY:-}" && -n "${BASE_REF:-}" && -n "${GH_TOKEN:-}" ]]; then
  if [[ ! "$REPOSITORY" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    reject "repository must be OWNER/REPO, got '${REPOSITORY}'" 'run this action in a GitHub Actions job, which supplies it'
  fi
  # shellcheck disable=SC2310 # validate_base_ref reports validation failure via its return code.
  if ! normalized_base_ref="$(validate_base_ref "$BASE_REF")"; then
    reject "base-ref must be a branch name, got '${BASE_REF}'" 'run this action on a pull_request or merge_group event, which supplies it'
  fi
  raw_config_path="${CONFIG_PATH:-automation.json}"
  if [[ -z "$raw_config_path" ]]; then
    raw_config_path="automation.json"
  fi
  # shellcheck disable=SC2310 # validate_config_path reports validation failure via its return code.
  if ! normalized_config_path="$(validate_config_path "$raw_config_path")"; then
    reject "invalid config-path '${raw_config_path}'" "set this step's config-path to a path relative to the repository root, such as automation.json"
  fi

  scratch="$(mktemp -d)"
  trap 'declare -F gh_api_calls_report >/dev/null && gh_api_calls_report; rm -rf -- "$scratch"' EXIT
  gh_stdout="$scratch/gh-stdout"
  # shellcheck disable=SC2034 # Read by sourced ../gh-api.sh.
  gh_stderr="$scratch/gh-stderr"
  # shellcheck disable=SC2034 # Read by sourced ../gh-api.sh.
  gh_headers="$scratch/gh-headers"
  # shellcheck source=../gh-api.sh
  source "${BASH_SOURCE[0]%/*}/../gh-api.sh"

  candidate_paths=("$normalized_config_path")
  if [[ "$normalized_config_path" == "automation.json" ]]; then
    candidate_paths+=(".github/automation.json")
  fi

  encoded_ref="$(jq -rn --arg ref "$normalized_base_ref" '$ref | @uri')"
  found_config=false
  found_path=""
  for candidate in "${candidate_paths[@]}"; do
    encoded_path="$(jq -rn --arg p "$candidate" '$p | split("/") | map(@uri) | join("/")')"
    # shellcheck disable=SC2310 # gh_api handles its own errexit; caller inspects GH_HTTP_STATUS.
    if gh_api GET "repos/${REPOSITORY}/contents/${encoded_path}?ref=${encoded_ref}" -H "Accept: application/vnd.github.raw+json"; then
      found_config=true
      found_path="$candidate"
      break
    elif [[ "$GH_HTTP_STATUS" == "404" ]]; then
      continue
    else
      reject "failed to read ${candidate} from ${REPOSITORY}@${normalized_base_ref} (HTTP ${GH_HTTP_STATUS:-unknown}): ${GH_MESSAGE}" 're-run this job. If it fails again with HTTP 401 or 403, give its token contents: read; with HTTP 5xx, wait until https://www.githubstatus.com reports no incident'
    fi
  done

  if [[ "$found_config" == true ]]; then
    config_fix="open a pull request that corrects ${found_path}. This check reads the copy on ${normalized_base_ref}, so it stays red on that pull request too, and an organization owner has to merge it"
    if ! jq -e 'type == "object"' <"$gh_stdout" >/dev/null 2>&1; then
      reject "${found_path} at ${REPOSITORY}@${normalized_base_ref} must be a valid JSON object" "$config_fix"
    fi
    jq_err="$scratch/jq-err"
    if ! config_options_json="$(jq -c "$translate_pr_contract_jq" <"$gh_stdout" 2>"$jq_err")"; then
      err_msg="$(head -n1 "$jq_err" || true)"
      reject "invalid ${found_path} at ${REPOSITORY}@${normalized_base_ref}: ${err_msg#jq: error (at *): }" "$config_fix"
    fi
  fi
fi

shared_exempt_authors='dependabot[bot],melodic-standards-sync[bot]'
draft="allow"
exempt_authors=""
enforce_hold_label="true"
allow_forks="false"

if jq -e 'has("draft") and (.draft != null)' <<<"$config_options_json" >/dev/null 2>&1; then
  draft="$(jq -r '.draft | tostring' <<<"$config_options_json")"
fi
if jq -e 'has("exempt-authors") and (.["exempt-authors"] != null)' <<<"$config_options_json" >/dev/null 2>&1; then
  exempt_authors="$(jq -r '.["exempt-authors"] | tostring' <<<"$config_options_json")"
fi
if jq -e 'has("enforce-hold-label") and (.["enforce-hold-label"] != null)' <<<"$config_options_json" >/dev/null 2>&1; then
  enforce_hold_label="$(jq -r '.["enforce-hold-label"] | tostring' <<<"$config_options_json")"
fi
if jq -e 'has("allow-forks") and (.["allow-forks"] != null)' <<<"$config_options_json" >/dev/null 2>&1; then
  allow_forks="$(jq -r '.["allow-forks"] | tostring' <<<"$config_options_json")"
fi

if [[ -n "${DRAFT:-}" ]]; then
  draft="$DRAFT"
fi
if [[ -n "${EXEMPT_AUTHORS:-}" ]]; then
  exempt_authors="$EXEMPT_AUTHORS"
fi
if [[ -n "${ENFORCE_HOLD_LABEL:-}" ]]; then
  enforce_hold_label="$ENFORCE_HOLD_LABEL"
fi
if [[ -n "${ALLOW_FORKS:-}" ]]; then
  allow_forks="$ALLOW_FORKS"
fi

if jq -e 'has("draft") and (.draft != null)' <<<"$options_json" >/dev/null 2>&1; then
  draft="$(jq -r '.draft | tostring' <<<"$options_json")"
fi
if jq -e 'has("exempt-authors") and (.["exempt-authors"] != null)' <<<"$options_json" >/dev/null 2>&1; then
  exempt_authors="$(jq -r '.["exempt-authors"] | tostring' <<<"$options_json")"
fi
if jq -e 'has("enforce-hold-label") and (.["enforce-hold-label"] != null)' <<<"$options_json" >/dev/null 2>&1; then
  enforce_hold_label="$(jq -r '.["enforce-hold-label"] | tostring' <<<"$options_json")"
fi
if jq -e 'has("allow-forks") and (.["allow-forks"] != null)' <<<"$options_json" >/dev/null 2>&1; then
  allow_forks="$(jq -r '.["allow-forks"] | tostring' <<<"$options_json")"
fi

exempt_authors="$(jq -rn --arg shared "$shared_exempt_authors" --arg added "$exempt_authors" '
  reduce ("\($shared),\($added)" | split(",")[] | gsub("^\\s+|\\s+$"; "") | select(. != "")) as $author
    ([]; if any(.[]; . == $author) then . else . + [$author] end)
  | join(",")
')"

option_fix="correct that value in this step's inputs in the calling workflow"
case "$draft" in
  allow | refuse) ;;
  *)
    reject "draft must be allow or refuse, got '${draft}'" "$option_fix"
    ;;
esac

case "$enforce_hold_label" in
  true | false) ;;
  *)
    reject "enforce-hold-label must be true or false, got '${enforce_hold_label}'" "$option_fix"
    ;;
esac

case "$allow_forks" in
  true | false) ;;
  *)
    reject "allow-forks must be true or false, got '${allow_forks}'" "$option_fix"
    ;;
esac

contract_options_json="$(jq -cn --argjson cfg "$config_options_json" --argjson opt "$options_json" '($cfg + ($opt | with_entries(select(.value != null)))) | del(.draft, .["exempt-authors"], .["enforce-hold-label"], .["allow-forks"])')"

{
  printf 'draft=%s\n' "$draft"
  printf 'exempt-authors=%s\n' "$exempt_authors"
  printf 'enforce-hold-label=%s\n' "$enforce_hold_label"
  printf 'allow-forks=%s\n' "$allow_forks"
  printf 'contract-options-json=%s\n' "$contract_options_json"
} >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
