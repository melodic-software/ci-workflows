#!/usr/bin/env bash
set -euo pipefail

use_metered="false"
if [[ "${METERED_ON:-}" == "true" ]]; then
  use_metered="true"
fi

automation_off="true"
if [[ "${ORG_ON:-}" == "true" && "${REPO_ON:-}" == "true" ]]; then
  automation_off="false"
fi

prov_off() {
  case "${1:-}" in
    claude | anthropic | claude-code) REPLY="${ANTHROPIC_OFF:-false}" ;;
    openai | codex) REPLY="${OPENAI_OFF:-false}" ;;
    google | gemini) REPLY="${GOOGLE_OFF:-false}" ;;
    *) REPLY="false" ;;
  esac
}

has_cred="false"
if [[ "${HAS_BYO:-false}" == "true" || "${HAS_OAUTH:-false}" == "true" ]] ||
  [[ "$use_metered" == "true" && "${HAS_CLAUDE_KEY:-false}" == "true" ]]; then
  has_cred="true"
fi

read -r code_prov <<<"${CODE_PROV:-}"
read -r sec_prov <<<"${SEC_PROV:-}"
read -r spec_prov <<<"${SPEC_PROV:-}"
code_prov="${code_prov,,}"
sec_prov="${sec_prov,,}"
spec_prov="${spec_prov,,}"

prov_off "$code_prov"
code_prov_off="$REPLY"
prov_off "$sec_prov"
sec_prov_off="$REPLY"
prov_off "$spec_prov"
spec_prov_off="$REPLY"

code_dis="false"
if [[ "$automation_off" == "true" || "${CODE_REVIEW_OFF:-false}" == "true" || "$code_prov_off" == "true" ]]; then
  code_dis="true"
fi
sec_dis="false"
if [[ "$automation_off" == "true" || "${SEC_REVIEW_OFF:-false}" == "true" || "$sec_prov_off" == "true" ]]; then
  sec_dis="true"
fi
spec_dis="false"
if [[ "$automation_off" == "true" || "$spec_prov_off" == "true" ]]; then
  spec_dis="true"
fi
all_ai_dis="false"
if [[ "$code_dis" == "true" && "$sec_dis" == "true" && "$spec_dis" == "true" ]]; then
  all_ai_dis="true"
fi

switch_json="$(printf '{"automationOff":%s,"codexProviderDisabled":%s,"codeReviewDisabled":%s,"securityReviewDisabled":%s,"codeProviderDisabled":%s,"securityProviderDisabled":%s,"specProviderDisabled":%s}' \
  "$automation_off" "${OPENAI_OFF:-false}" "${CODE_REVIEW_OFF:-false}" "${SEC_REVIEW_OFF:-false}" "$code_prov_off" "$sec_prov_off" "$spec_prov_off")"

github_output="${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
printf 'use-metered-api-keys=%s\ncode-has-primary-key=%s\nsec-has-primary-key=%s\nspec-has-primary-key=%s\ncode-claude-disabled=%s\nsec-claude-disabled=%s\nspec-claude-disabled=%s\nall-ai-disabled=%s\nswitch-flags=%s\n' \
  "$use_metered" "$has_cred" "$has_cred" "$has_cred" \
  "$code_dis" "$sec_dis" "$spec_dis" "$all_ai_dis" "$switch_json" >>"$github_output"
