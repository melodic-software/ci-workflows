#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

options_json="${OPTIONS_JSON:-}"
if [[ -z "$options_json" ]]; then
  options_json='{}'
fi

if ! jq -e 'type == "object"' <<<"$options_json" >/dev/null 2>&1; then
  echo '::error::check-pr-contract: options-json must be a JSON object'
  exit 1
fi

unknown_keys="$(jq -r 'keys - ["draft","exempt-authors","enforce-hold-label","hold-label","types","require-scope","do-not-merge-label","linkage-label","linkage-mode","issue-ref-pattern","pr-template-path","rate-limit-wait-seconds"] | join(", ")' <<<"$options_json")"
if [[ -n "$unknown_keys" ]]; then
  echo "::error::check-pr-contract: options-json contains unsupported key(s): ${unknown_keys}"
  exit 1
fi

draft="${DRAFT:-allow}"
exempt_authors="${EXEMPT_AUTHORS:-}"
enforce_hold_label="${ENFORCE_HOLD_LABEL:-false}"

if jq -e 'has("draft") and (.draft != null)' <<<"$options_json" >/dev/null 2>&1; then
  draft="$(jq -r '.draft | tostring' <<<"$options_json")"
fi
if jq -e 'has("exempt-authors") and (.["exempt-authors"] != null)' <<<"$options_json" >/dev/null 2>&1; then
  exempt_authors="$(jq -r '.["exempt-authors"] | tostring' <<<"$options_json")"
fi
if jq -e 'has("enforce-hold-label") and (.["enforce-hold-label"] != null)' <<<"$options_json" >/dev/null 2>&1; then
  enforce_hold_label="$(jq -r '.["enforce-hold-label"] | tostring' <<<"$options_json")"
fi

case "$draft" in
  allow | refuse) ;;
  *)
    echo "::error::check-pr-contract: draft must be allow or refuse, got '${draft}'"
    exit 1
    ;;
esac

case "$enforce_hold_label" in
  true | false) ;;
  *)
    echo "::error::check-pr-contract: enforce-hold-label must be true or false, got '${enforce_hold_label}'"
    exit 1
    ;;
esac

contract_options_json="$(jq -c 'del(.draft, .["exempt-authors"], .["enforce-hold-label"])' <<<"$options_json")"

{
  printf 'draft=%s\n' "$draft"
  printf 'exempt-authors=%s\n' "$exempt_authors"
  printf 'enforce-hold-label=%s\n' "$enforce_hold_label"
  printf 'contract-options-json=%s\n' "$contract_options_json"
} >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
