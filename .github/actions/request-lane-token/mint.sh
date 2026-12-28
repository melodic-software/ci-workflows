#!/usr/bin/env bash
# shellcheck disable=SC2310 # helper functions intentionally return non-zero inside conditionals
set -euo pipefail
shopt -s inherit_errexit
umask 077

BROKER_URL="${BROKER_URL:-}"
BROKER_AUDIENCE="${BROKER_AUDIENCE:-${AUDIENCE:-}}"
LANE="${LANE:-}"
ACTIVITY="${ACTIVITY:-}"
PR_NUMBER="${PR_NUMBER:-}"
EXISTING_TOKEN="${EXISTING_TOKEN:-}"
ALLOW_KILL_SWITCH_SKIP="${ALLOW_KILL_SWITCH_SKIP:-}"
ALLOW_CLOSED_PR_SKIP="${ALLOW_CLOSED_PR_SKIP:-}"
OPTIONS_JSON="${OPTIONS_JSON:-}"
REQUIRE_BROKER="${REQUIRE_BROKER:-}"
RELEASE="${RELEASE:-}"
REPOSITORY_IDS="${REPOSITORY_IDS:-}"
EFFECT="${EFFECT:-}"
CONTENTS="${CONTENTS:-}"
PULL_REQUESTS="${PULL_REQUESTS:-}"
ISSUES="${ISSUES:-}"
ACTIONS="${ACTIONS:-}"
ACTIONS_VARIABLES="${ACTIONS_VARIABLES:-}"
VERIFY_GRANT="${VERIFY_GRANT:-}"
REQUIRE_MINT_ID="${REQUIRE_MINT_ID:-}"
RUNNER_TEMP="${RUNNER_TEMP:-/tmp}"
GITHUB_API_URL="${GITHUB_API_URL:-https://api.github.com}"
GITHUB_REPOSITORY_ID="${GITHUB_REPOSITORY_ID:-}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-}"
GITHUB_OUTPUT="${GITHUB_OUTPUT:-}"

one_line() { tr -cd '[:print:]' | cut -c1-300; }

fail() {
  local msg="$1" title="${2:-}"
  echo "::error${title:+ title=$title}::${msg}" >&2
  if [[ -n "$GITHUB_STEP_SUMMARY" ]]; then
    printf -- '- %s\n' "$msg" >>"$GITHUB_STEP_SUMMARY"
  fi
  if [[ -n "$GITHUB_OUTPUT" ]]; then
    printf 'failure-reason=%s\n' "$(one_line <<<"$msg")" >>"$GITHUB_OUTPUT"
  fi
  exit 1
}

if [[ -n "$OPTIONS_JSON" && "$OPTIONS_JSON" != "{}" ]]; then
  jq -e 'type == "object"' >/dev/null 2>&1 <<<"$OPTIONS_JSON" || fail "options-json must be a JSON object"
  unknown_keys="$(jq -r 'keys - ["require-broker","existing-token","release","repository-ids","effect","contents","pull-requests","issues","actions","actions-variables","kill-switch-ok","closed-pr-ok","other-base-ok","verify-grant","require-mint-id"] | join(", ")' <<<"$OPTIONS_JSON")"
  [[ -z "$unknown_keys" ]] || fail "options-json contains unsupported key(s): ${unknown_keys}"
  opt_of() {
    jq -r --arg key "$1" 'if has($key) and (.[$key] | type) != "null" then (.[$key] | tostring) else "" end' <<<"$OPTIONS_JSON"
  }
  [[ -n "$REQUIRE_BROKER" ]] || REQUIRE_BROKER="$(opt_of require-broker)"
  [[ -n "$EXISTING_TOKEN" ]] || EXISTING_TOKEN="$(opt_of existing-token)"
  [[ -n "$RELEASE" ]] || RELEASE="$(opt_of release)"
  if [[ -z "$REPOSITORY_IDS" ]]; then
    REPOSITORY_IDS="$(jq -rc 'if has("repository-ids") and (.["repository-ids"] | type) != "null" then .["repository-ids"] else "" end' <<<"$OPTIONS_JSON")"
  fi
  [[ -n "$EFFECT" ]] || EFFECT="$(opt_of effect)"
  [[ -n "$CONTENTS" ]] || CONTENTS="$(opt_of contents)"
  [[ -n "$PULL_REQUESTS" ]] || PULL_REQUESTS="$(opt_of pull-requests)"
  [[ -n "$ISSUES" ]] || ISSUES="$(opt_of issues)"
  [[ -n "$ACTIONS" ]] || ACTIONS="$(opt_of actions)"
  [[ -n "$ACTIONS_VARIABLES" ]] || ACTIONS_VARIABLES="$(opt_of actions-variables)"
  [[ -n "$VERIFY_GRANT" ]] || VERIFY_GRANT="$(opt_of verify-grant)"
  [[ -n "$REQUIRE_MINT_ID" ]] || REQUIRE_MINT_ID="$(opt_of require-mint-id)"
  opt_ks="$(opt_of kill-switch-ok)"
  if [[ -n "$opt_ks" && (-z "$ALLOW_KILL_SWITCH_SKIP" || "$ALLOW_KILL_SWITCH_SKIP" == "false") ]]; then
    ALLOW_KILL_SWITCH_SKIP="$opt_ks"
  fi
  opt_closed_pr="$(opt_of closed-pr-ok)"
  if [[ -n "$opt_closed_pr" && (-z "$ALLOW_CLOSED_PR_SKIP" || "$ALLOW_CLOSED_PR_SKIP" == "false") ]]; then
    ALLOW_CLOSED_PR_SKIP="$opt_closed_pr"
  fi
  allow_other_base_skip="$(opt_of other-base-ok)"
fi

REQUIRE_BROKER="${REQUIRE_BROKER:-false}"
ALLOW_KILL_SWITCH_SKIP="${ALLOW_KILL_SWITCH_SKIP:-false}"
ALLOW_CLOSED_PR_SKIP="${ALLOW_CLOSED_PR_SKIP:-false}"
allow_other_base_skip="${allow_other_base_skip:-false}"

case "$REQUIRE_BROKER" in
  true | false) ;;
  *) fail "require-broker must be true or false" ;;
esac
case "$ALLOW_KILL_SWITCH_SKIP" in
  true | false) ;;
  *) fail "Invalid allow-kill-switch-skip" ;;
esac
case "$ALLOW_CLOSED_PR_SKIP" in
  true | false) ;;
  *) fail "Invalid closed-pr-ok" ;;
esac
case "$allow_other_base_skip" in
  true | false) ;;
  *) fail "Invalid other-base-ok" ;;
esac

if [[ -n "$EXISTING_TOKEN" ]]; then
  exit 0
fi

if [[ -z "$BROKER_URL" || -z "$BROKER_AUDIENCE" ]]; then
  if [[ "$REQUIRE_BROKER" == "true" ]]; then
    if [[ -z "$BROKER_URL" ]]; then
      fail "lane-token-unconfigured: broker-url is empty"
    fi
    fail "lane-token-unconfigured: broker-audience is empty"
  fi
  exit 0
fi

[[ $BROKER_URL =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._/-]*)?$ ]] ||
  fail "lane-token-unconfigured: Invalid broker-url"
[[ $BROKER_AUDIENCE =~ ^[A-Za-z0-9._:-]+$ ]] ||
  fail "lane-token-unconfigured: Invalid broker-audience"
name_re='^[a-z][a-z0-9]*(-[a-z0-9]+)*$'
[[ $LANE =~ $name_re ]] || fail "Invalid lane"
[[ $ACTIVITY =~ $name_re ]] || fail "Invalid activity"
if [[ -n "$PR_NUMBER" ]]; then
  [[ $PR_NUMBER =~ ^[1-9][0-9]*$ ]] || fail "Invalid pr-number"
fi
if [[ -n "$RELEASE" ]]; then
  [[ $RELEASE =~ ^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,5})$ ]] ||
    fail "the release must be one MAJOR.MINOR.PATCH"
fi

grant_mode="false"
if [[ "$VERIFY_GRANT" == "true" || -n "$EFFECT" || -n "$CONTENTS" || -n "$PULL_REQUESTS" || -n "$ISSUES" || -n "$ACTIONS" || -n "$ACTIONS_VARIABLES" ]]; then
  grant_mode="true"
  [[ $EFFECT =~ $name_re ]] || fail "the effect must be a kebab-case name"
  for value in "$CONTENTS" "$PULL_REQUESTS" "$ISSUES"; do
    [[ $value == read || $value == write ]] ||
      fail "the resolved grant must be read or write for contents, pull-requests and issues"
  done
  [[ -z $ACTIONS || $ACTIONS == read ]] || fail "the resolved grant's actions must be read or empty"
  [[ -z $ACTIONS_VARIABLES || $ACTIONS_VARIABLES == write ]] || fail "the resolved grant's actions-variables must be write or empty"
  [[ $GITHUB_REPOSITORY_ID =~ ^[1-9][0-9]*$ ]] || fail "GITHUB_REPOSITORY_ID must be a positive integer for grant verification"
fi
if [[ "$REQUIRE_MINT_ID" == "true" ]]; then
  require_mint_id="true"
elif [[ "$REQUIRE_MINT_ID" == "false" ]]; then
  require_mint_id="false"
else
  require_mint_id="$grant_mode"
fi

[[ -n ${ACTIONS_ID_TOKEN_REQUEST_URL:-} && -n ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]] ||
  fail "Missing OIDC env; job needs permissions id-token: write"

resp="${RUNNER_TEMP}/lane-broker-response-$$.json"
headers="${RUNNER_TEMP}/lane-broker-headers-$$.txt"
oidc_headers="${RUNNER_TEMP}/lane-broker-oidc-headers-$$.txt"
issued=""

revoke() {
  printf 'Authorization: Bearer %s\n' "$1" |
    curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -X DELETE -H @- \
      -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \
      "${GITHUB_API_URL%/}/installation/token" || true
}

cleanup() {
  local rc=$?
  rm -f "$resp" "$headers" "$oidc_headers"
  if [[ "$rc" -ne 0 && -n "$issued" ]]; then
    echo "Revoke attempt returned $(revoke "$issued")" >&2
  fi
}
trap cleanup EXIT

repo_ids_json="null"
if [[ -n "$REPOSITORY_IDS" ]]; then
  if [[ "$REPOSITORY_IDS" == \[* ]]; then
    repo_ids_json="$(jq -ce 'if type == "array" and length > 0 and length <= 20 and all(.[]; (type == "number" and . > 0 and . == floor) or (type == "string" and test("^[1-9][0-9]*$"))) then map(tonumber) | unique else empty end' <<<"$REPOSITORY_IDS" 2>/dev/null)" ||
      fail "repository-ids must be a non-empty array of 1..20 positive integers"
  else
    repo_ids_json="$(jq -Rce 'split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0)) | if length > 0 and length <= 20 and all(.[]; test("^[1-9][0-9]*$")) then map(tonumber) | unique else empty end' <<<"$REPOSITORY_IDS" 2>/dev/null)" ||
      fail "repository-ids must be a comma-separated list of 1..20 positive integers"
  fi
fi

body="$(jq -cn --arg lane "$LANE" --arg activity "$ACTIVITY" --arg pr "$PR_NUMBER" --arg release "$RELEASE" --argjson repo_ids "$repo_ids_json" \
  '{lane: $lane, activity: $activity}
    + (if $pr == "" then {} else {pr_number: ($pr | tonumber)} end)
    + (if $release == "" then {} else {release: $release} end)
    + (if $repo_ids == null then {} else {repository_ids: $repo_ids} end)')"

field_of() { jq -r --arg key "$1" 'if type == "object" and (.[$key] | type) == "string" then .[$key] else "" end' "$resp"; }
reason_of() { field_of reason 2>/dev/null || true; }
detail_of() { field_of detail 2>/dev/null | one_line || true; }

IFS=',' read -r -a backoff <<<"${RETRY_BACKOFF_CSV:-20,40}"
budget="${RETRY_BUDGET_SECONDS:-60}"
attempt=0
waited=0
retried=""
rate_limit=""

retry_after() {
  [[ -f "$1" ]] || return 0
  tr -d '\r' <"$1" |
    awk -F': *' 'tolower($1) == "retry-after" && $2 ~ /^[0-9]+$/ && length($2) <= 6 { v = $2 + 0 } END { print v }'
}

backoff_delay() {
  local cap="${backoff[attempt]}"
  if [[ "$cap" -gt 0 ]]; then
    delay=$((RANDOM % (cap + 1)))
  else
    delay=0
  fi
  [[ -z "${1:-}" || "$1" -le "$delay" ]] || delay="$1"
  [[ $((waited + delay)) -le "$budget" ]]
}

oidc_sep="&"
if [[ $ACTIONS_ID_TOKEN_REQUEST_URL != *\?* ]]; then
  oidc_sep="?"
fi

while :; do
  rm -f "$oidc_headers" "$headers" "$resp"
  rc=0
  oidc_json="$(
    printf 'Authorization: bearer %s\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" |
      curl -fsS --connect-timeout 10 --max-time 30 -D "$oidc_headers" -H @- "${ACTIONS_ID_TOKEN_REQUEST_URL}${oidc_sep}audience=${BROKER_AUDIENCE}"
  )" || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    code=""
    [[ ! -f "$oidc_headers" ]] ||
      code="$(tr -d '\r' <"$oidc_headers" | awk '$1 ~ /^HTTP\// { c = $2 } END { print c }')" || code=""
    title="GitHub server error"
    case "$rc" in
      22)
        [[ $code =~ ^(5[0-9][0-9]|429)$ ]] || fail "the OIDC token request failed"
        [[ "$code" != 429 ]] || title="GitHub rate limit"
        why="HTTP $code"
        ;;
      6 | 7 | 16 | 18 | 28 | 35 | 52 | 55 | 56) why="curl exit $rc" ;;
      *) fail "the OIDC token request failed" ;;
    esac
    final="the OIDC token request failed: $why on attempt $((attempt + 1)) of $((${#backoff[@]} + 1))"
    [[ "$attempt" -lt ${#backoff[@]} ]] || fail "$final" "$title"
    after="$(retry_after "$oidc_headers")" || after=""
    backoff_delay "$after" || fail "$final; the next wait would pass the 1-minute retry budget" "$title"
    retried="a failed OIDC token request ($why)"
    attempt=$((attempt + 1))
    waited=$((waited + delay))
    echo "::warning::lane-token-retry: the OIDC token request failed: $why; retry $attempt of ${#backoff[@]} in ${delay}s"
    [[ "$delay" -eq 0 ]] || sleep "$delay"
    continue
  fi

  oidc="$(jq -r 'if type == "object" and (.value | type) == "string" then .value else "" end' <<<"$oidc_json")" ||
    fail "the OIDC token request failed"
  unset oidc_json
  [[ -n "$oidc" ]] || fail "Empty OIDC token response"
  echo "::add-mask::$oidc"

  status=000
  if code="$(
    printf 'Authorization: Bearer %s\n' "$oidc" |
      curl -sS --proto '=https' --connect-timeout 10 --max-time 60 -o "$resp" -D "$headers" -w '%{http_code}' \
        -X POST -H @- -H 'Content-Type: application/json' --data-binary "$body" "$BROKER_URL"
  )"; then
    status="$code"
  fi
  unset oidc

  reason="$(reason_of)"
  [[ $status == 503 && $attempt -lt ${#backoff[@]} && $reason =~ ^github-(unavailable|rate-limited)$ ]] || break
  after="$(retry_after "$headers")" || after=""
  if [[ "$reason" == "github-rate-limited" ]]; then
    delay="${after:-60}"
    if [[ $((waited + delay)) -gt "$budget" ]]; then
      limit="$(field_of limit 2>/dev/null)" || limit=""
      [[ $limit =~ ^(primary|secondary)$ ]] || limit=unknown
      resource="$(field_of resource 2>/dev/null)" || resource=""
      [[ $resource =~ ^[a-z_]{1,40}$ ]] || resource=""
      resets="$(jq -rn --argjson s "$delay" 'now + $s | ceil | todate')"
      when="resets at"
      [[ -n "$after" ]] || when="sent no Retry-After, so its earliest retry is"
      rate_limit="; GitHub's ${limit} rate limit${resource:+ ($resource)} ${when} ${resets}, past the 1-minute retry budget"
      break
    fi
    jitter=$((RANDOM % 21))
    [[ "$jitter" -le $((budget - waited - delay)) ]] || jitter=$((budget - waited - delay))
    if [[ "${RETRY_JITTER_MAX:-20}" == "0" ]]; then
      jitter=0
    fi
    delay=$((delay + jitter))
  else
    backoff_delay "$after" || break
  fi
  detail="$(detail_of)"
  retried="503 with reason ${reason}${detail:+: $detail}"
  attempt=$((attempt + 1))
  waited=$((waited + delay))
  echo "::warning::lane-token-retry: the broker answered ${retried}; retry $attempt of ${#backoff[@]} in ${delay}s"
  [[ "$delay" -eq 0 ]] || sleep "$delay"
done

if [[ "$status" == 000 ]]; then
  fail "broker-unreachable: the lanes token broker gave no response${retried:+, after $retried}"
fi

if [[ "$status" != 200 ]]; then
  raw_reason="$reason"
  raw_detail="$(field_of detail 2>/dev/null || true)"
  reason="$(jq -r 'if type == "object" and .reason != null then (.reason | tostring | .[0:80]) else "unknown" end' "$resp" 2>/dev/null || echo "unknown")"
  [[ -n "$reason" ]] || reason="unknown"
  detail="$(detail_of)"
  [[ $retried != "503 with reason $raw_reason" && $retried != "503 with reason $raw_reason: "* ]] || retried=""
  [[ "$raw_reason" != "mint-unavailable" ]] ||
    detail="${detail}; final: the broker had reserved this job's one mint, so no retry can mint it"
  detail="${detail}${rate_limit}${retried:+, after $retried}"

  skip_cleanly() {
    local message="$3 (HTTP 403, reason: ${raw_reason})"
    [[ -z "$GITHUB_STEP_SUMMARY" ]] || printf -- '- Lane OIDC token mint skipped for %s/%s: %s\n' "$LANE" "$ACTIVITY" "$message" >>"$GITHUB_STEP_SUMMARY"
    echo "::notice::${LANE}/${ACTIVITY}: ${message}; skipping cleanly"
    printf 'skip-status=%s\nskip-reason=%s\n' "$1" "$2" >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
    exit 0
  }
  if [[ "$status" == "403" && "$ALLOW_KILL_SWITCH_SKIP" == "true" && "$raw_reason" == "kill-switch" ]]; then
    skip_cleanly skipped-kill-switch kill-switch "the broker's kill switch is active"
  fi
  if [[ "$status" == "403" && -n "$PR_NUMBER" && "$raw_reason" == "pr-not-eligible" ]]; then
    if [[ "$ALLOW_CLOSED_PR_SKIP" == "true" && "$raw_detail" == "pull request ${PR_NUMBER} is not open" ]]; then
      skip_cleanly skipped-pr-closed pr-not-open "PR #${PR_NUMBER} is no longer open"
    fi
    if [[ "$allow_other_base_skip" == "true" && "$raw_detail" == "pull request ${PR_NUMBER} does not target main" ]]; then
      skip_cleanly skipped-pr-other-base pr-other-base "PR #${PR_NUMBER} does not target main"
    fi
  fi
  fail "lane-token-denied: Broker refused ${LANE}/${ACTIVITY} token (HTTP ${status}, reason: ${reason})${detail:+: $detail}"
fi

tok="$(field_of token)"
[[ -n "$tok" && $tok =~ ^[A-Za-z0-9_.-]+$ ]] || fail "lane-token-denied: Broker returned 200 without usable token"
echo "::add-mask::$tok"
issued="$tok"

expected_repo_ids_json="$(jq -cn --arg repo "$GITHUB_REPOSITORY_ID" --argjson req "$repo_ids_json" 'if $req != null then $req elif ($repo | test("^[1-9][0-9]*$")) then [($repo | tonumber)] else null end')"
if [[ "$grant_mode" == "true" ]]; then
  got="$(jq -c '{effect, permissions, lane, activity, repository_ids: (if (.repository_ids | type) == "array" then (.repository_ids | sort) else .repository_ids end)}' "$resp")"
  want="$(jq -cn --arg effect "$EFFECT" --arg c "$CONTENTS" --arg p "$PULL_REQUESTS" --arg i "$ISSUES" \
    --arg a "$ACTIONS" --arg v "$ACTIONS_VARIABLES" --arg lane "$LANE" --arg activity "$ACTIVITY" --argjson rids "$expected_repo_ids_json" \
    '{effect: $effect, permissions: ({contents: $c, pull_requests: $p, issues: $i}
      + (if $a == "" then {} else {actions: $a} end)
      + (if $v == "" then {} else {actions_variables: $v} end)),
      lane: $lane, activity: $activity, repository_ids: ($rids | if type == "array" then sort else . end)}')"
  if [[ "$(jq -n --argjson got "$got" --argjson want "$want" '$got == $want')" != "true" ]]; then
    fail "effect-mismatch: the broker granted $(one_line <<<"$got"), this job resolved ${want}"
  fi
else
  present_ok="$(jq -r --arg lane "$LANE" --arg activity "$ACTIVITY" --argjson rids "$expected_repo_ids_json" --argjson req "$repo_ids_json" '
    (if has("lane") and .lane != null then .lane == $lane else true end)
    and (if has("activity") and .activity != null then .activity == $activity else true end)
    and (if $req != null
         then (has("repository_ids") and (.repository_ids | type) == "array" and (.repository_ids | sort) == ($rids | sort))
         elif has("repository_ids") and .repository_ids != null and $rids != null
         then ((.repository_ids | type) == "array" and (.repository_ids | sort) == ($rids | sort))
         else true end)
    | tostring
  ' "$resp" 2>/dev/null || echo "false")"
  if [[ "$present_ok" != "true" ]]; then
    fail "effect-mismatch: broker response lane, activity, or repository_ids did not match caller request"
  fi
fi

expires="$(field_of expires_at | one_line)"
mint_id="$(field_of mint_id | one_line)"
if [[ "$require_mint_id" == "true" && ! $mint_id =~ ^[0-9]+-[0-9]+$ ]]; then
  fail "lane-token-denied: the broker's 200 carries no valid mint id"
fi

{
  printf 'token=%s\n' "$tok"
  [[ -z "$expires" ]] || printf 'expires-at=%s\n' "$expires"
  [[ -z "$mint_id" ]] || printf 'mint-id=%s\n' "$mint_id"
} >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

if [[ -n "$GITHUB_STEP_SUMMARY" && (-n "$EFFECT" || -n "$mint_id" || -n "$expires") ]]; then
  printf -- '- Lane token minted: effect `%s`, mint `%s`, expires `%s`\n' "${EFFECT:-unspecified}" "${mint_id:-none}" "${expires:-unknown}" >>"$GITHUB_STEP_SUMMARY"
fi

issued=""

quota="$(jq -r 'if type == "object" and has("rate_limit") then .rate_limit
  | if type == "object" and ([.remaining, .limit, .reset] | all(type == "number" and . >= 0 and . == floor))
    then "\(.remaining) \(.limit) \(.reset)" else "malformed" end
  else "" end' "$resp" 2>/dev/null)" || quota=malformed
if [[ $quota =~ ^([0-9]{1,9})\ ([0-9]{1,9})\ ([0-9]{1,12})$ ]] &&
  [[ "${BASH_REMATCH[1]}" -le "${BASH_REMATCH[2]}" && "${BASH_REMATCH[2]}" -gt 0 ]]; then
  remaining="${BASH_REMATCH[1]}"
  limit="${BASH_REMATCH[2]}"
  resets="$(jq -rn --argjson s "${BASH_REMATCH[3]}" '$s | todate')" || resets=unknown
  echo "api-budget: mint lanes-app core remaining=${remaining} used=$((limit - remaining)) limit=${limit} reset=${resets}"
  if [[ -n "$GITHUB_STEP_SUMMARY" ]]; then
    printf -- '- Lanes App REST quota at mint: `%s` of `%s` remaining, resets `%s`\n' "$remaining" "$limit" "$resets" >>"$GITHUB_STEP_SUMMARY"
  fi
elif [[ -n "$quota" ]]; then
  echo "::warning::lane-token-quota-unread: the broker's rate_limit is not remaining, limit and reset as whole numbers, remaining at most limit"
fi
