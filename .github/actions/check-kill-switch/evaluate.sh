#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

ORG_ON="${ORG_ON:-}"
REPO_ON="${REPO_ON:-}"
SWITCH_NAME="${SWITCH_NAME:-}"
SWITCH_EXPECTED="${SWITCH_EXPECTED:-}"
NAMED_VAR="${NAMED_VAR:-${METERED_ON:-}}"
GATE_PROCEED="${GATE_PROCEED:-true}"
GATE_REASON="${GATE_REASON:-ok}"

lanes_ok="false"
if [[ "$ORG_ON" == "true" && "$REPO_ON" == "true" ]]; then
  lanes_ok="true"
fi

switch_ok="$lanes_ok"
if [[ -n "$SWITCH_NAME" ]]; then
  if [[ ! "$SWITCH_NAME" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    switch_ok="false"
  elif [[ -n "$SWITCH_EXPECTED" ]]; then
    [[ "$NAMED_VAR" == "$SWITCH_EXPECTED" ]] || switch_ok="false"
  elif [[ "$SWITCH_NAME" == *_ENABLED ]]; then
    [[ "$NAMED_VAR" == "true" ]] || switch_ok="false"
  elif [[ "$NAMED_VAR" == "true" ]]; then
    switch_ok="false"
  fi
fi

trigger_trusted="false"
if [[ "$GATE_PROCEED" == "true" ]]; then
  trigger_trusted="true"
fi

proceed="false"
reason="$GATE_REASON"
if [[ "$trigger_trusted" != "true" ]]; then
  :
elif [[ "$lanes_ok" != "true" ]]; then
  reason="automation-lanes-disabled"
elif [[ "$switch_ok" == "true" ]]; then
  proceed="true"
else
  reason="switch-disabled"
fi

printf 'proceed=%s\nreason=%s\nswitch-enabled=%s\ntrigger-trusted=%s\n' \
  "$proceed" "$reason" "$switch_ok" "$trigger_trusted" >>"$GITHUB_OUTPUT"

case "$reason" in
  automation-lanes-disabled)
    fix="Set the variables \`AUTOMATION_LANES_ENABLED\` and \`AUTOMATION_LANES_REPO_ENABLED\` to \`true\`."
    ;;
  switch-disabled) fix="Set the variable \`$SWITCH_NAME\` to the value that permits this workflow." ;;
  untrusted-* | bot-actor) fix="Start the run as a person whom the trigger policy trusts." ;;
  *) fix="Read the log of the step that checks the trigger." ;;
esac

if [[ "$proceed" == "true" ]]; then
  echo "Trigger accepted: reason $reason, trigger trusted $trigger_trusted, switches enabled $switch_ok${SWITCH_NAME:+, switch $SWITCH_NAME}"
elif [[ -n "${GITHUB_STEP_SUMMARY:-}" && ! -d "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    printf '### Verify Trigger\n\n'
    printf '| Field | Value |\n| --- | --- |\n'
    printf "| Proceed | \`%s\` |\n" "$proceed"
    printf "| Reason | \`%s\` |\n" "$reason"
    printf "| Trigger trusted | \`%s\` |\n" "$trigger_trusted"
    printf "| Switches enabled | \`%s\` |\n" "$switch_ok"
    printf '| Fix | %s |\n' "$fix"
    if [[ -n "$SWITCH_NAME" ]]; then
      printf "| Switch | \`%s\` |\n" "$SWITCH_NAME"
    fi
  } >>"$GITHUB_STEP_SUMMARY" 2>/dev/null || true
fi
