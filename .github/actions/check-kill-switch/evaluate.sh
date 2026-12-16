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
  switch_ok="false"
  if [[ ! "$SWITCH_NAME" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    :
  elif [[ -n "$SWITCH_EXPECTED" ]]; then
    [[ "$lanes_ok" == "true" && "$NAMED_VAR" == "$SWITCH_EXPECTED" ]] && switch_ok="true"
  elif [[ "$SWITCH_NAME" == *_ENABLED ]]; then
    [[ "$lanes_ok" == "true" && "$NAMED_VAR" == "true" ]] && switch_ok="true"
  elif [[ "$lanes_ok" == "true" && "$NAMED_VAR" != "true" ]]; then
    switch_ok="true"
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
elif [[ "$switch_ok" != "true" ]]; then
  reason="switch-disabled"
else
  proceed="true"
fi

printf 'proceed=%s\nreason=%s\nswitch-enabled=%s\ntrigger-trusted=%s\n' \
  "$proceed" "$reason" "$switch_ok" "$trigger_trusted" >>"$GITHUB_OUTPUT"
