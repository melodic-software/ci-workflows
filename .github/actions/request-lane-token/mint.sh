#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ -n "${EXISTING_TOKEN:-}" ]]; then
  exit 0
fi

if [[ -z "${BROKER_URL:-}" || -z "${BROKER_AUDIENCE:-}" ]]; then
  exit 0
fi

[[ $BROKER_URL =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._/-]*)?$ ]] || {
  echo "Invalid broker-url" >&2
  exit 1
}
[[ $BROKER_AUDIENCE =~ ^[A-Za-z0-9._:-]+$ ]] || {
  echo "Invalid broker-audience" >&2
  exit 1
}
[[ ${LANE:-} =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ ]] || {
  echo "Invalid lane" >&2
  exit 1
}
[[ ${ACTIVITY:-} =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ ]] || {
  echo "Invalid activity" >&2
  exit 1
}
if [[ -n "${PR_NUMBER:-}" ]]; then
  [[ $PR_NUMBER =~ ^[1-9][0-9]*$ ]] || {
    echo "Invalid pr-number" >&2
    exit 1
  }
fi
case "${ALLOW_KILL_SWITCH_SKIP:-false}" in
  true | false | "") ;;
  *)
    echo "Invalid allow-kill-switch-skip" >&2
    exit 1
    ;;
esac
[[ -n ${ACTIONS_ID_TOKEN_REQUEST_URL:-} && -n ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]] || {
  echo "Missing OIDC env" >&2
  exit 1
}

oidc_sep="&"
if [[ $ACTIONS_ID_TOKEN_REQUEST_URL != *\?* ]]; then
  oidc_sep="?"
fi
oidc_json=$(
  printf 'Authorization: bearer %s\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" |
    curl -fsS --connect-timeout 10 --max-time 30 -H @- "${ACTIONS_ID_TOKEN_REQUEST_URL}${oidc_sep}audience=${BROKER_AUDIENCE}"
)
oidc=$(jq -r 'if type == "object" and (.value | type) == "string" then .value else "" end' <<<"$oidc_json")
[[ -n "$oidc" ]] || {
  echo "Empty OIDC token response" >&2
  exit 1
}
echo "::add-mask::$oidc"

resp="${RUNNER_TEMP:-/tmp}/lane-broker-response-$$.json"
trap 'rm -f "$resp"' EXIT

if [[ -n "${PR_NUMBER:-}" ]]; then
  body=$(jq -cn --arg lane "$LANE" --arg activity "$ACTIVITY" --argjson pr "$PR_NUMBER" '{lane: $lane, activity: $activity, pr_number: $pr}')
else
  body=$(jq -cn --arg lane "$LANE" --arg activity "$ACTIVITY" '{lane: $lane, activity: $activity}')
fi

status=000
if code=$(
  printf 'Authorization: Bearer %s\n' "$oidc" |
    curl -sS --proto '=https' --connect-timeout 10 --max-time 60 -o "$resp" -w '%{http_code}' \
      -X POST -H @- -H 'Content-Type: application/json' --data-binary "$body" "$BROKER_URL"
); then
  status="$code"
fi
unset oidc oidc_json

if [[ "$status" != 200 ]]; then
  raw_reason=$(jq -r 'if type == "object" and (.reason | type) == "string" then .reason else "" end' "$resp" 2>/dev/null || true)
  reason=$(jq -r 'if type == "object" and .reason != null then (.reason | tostring | .[0:80]) else "unknown" end' "$resp" 2>/dev/null || echo "unknown")
  [[ -n "$reason" ]] || reason="unknown"
  if [[ "$status" == "403" && "${ALLOW_KILL_SWITCH_SKIP:-false}" == "true" && "$raw_reason" == "kill-switch" ]]; then
    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
      printf -- '- Lane OIDC token mint skipped for %s/%s (HTTP 403, reason: kill-switch)\n' "$LANE" "$ACTIVITY" >>"$GITHUB_STEP_SUMMARY"
    fi
    echo "Broker kill-switch active for ${LANE}/${ACTIVITY} (HTTP 403, reason: kill-switch); skipping cleanly"
    {
      echo "skip-status=skipped-kill-switch"
      echo "skip-reason=kill-switch"
    } >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
    exit 0
  fi
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf -- '- Lane OIDC token mint failed for %s/%s (HTTP %s, reason: %s)\n' "$LANE" "$ACTIVITY" "$status" "$reason" >>"$GITHUB_STEP_SUMMARY"
  fi
  echo "Broker refused ${LANE}/${ACTIVITY} token (HTTP ${status}, reason: ${reason})" >&2
  exit 1
fi

tok=$(jq -r 'if type == "object" and (.token | type) == "string" then .token else "" end' "$resp")
[[ -n "$tok" ]] || {
  echo "Broker returned 200 without token" >&2
  exit 1
}
echo "::add-mask::$tok"
printf 'token=%s\n' "$tok" >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
