#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RESOLVE="$SCRIPT_DIR/resolve-options.sh"
DRAFT="$SCRIPT_DIR/../report-ci-status/draft.sh"

scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$expected" != "$actual" ]]; then
    echo "FAIL: $label: expected '$expected', got '$actual'" >&2
    exit 1
  fi
  echo "PASS: $label"
}

run_resolve() {
  local out="$scratch/out"
  : >"$out"
  GITHUB_OUTPUT="$out" "$@" bash "$RESOLVE"
  cat "$out"
}

out="$(run_resolve env DRAFT=refuse EXEMPT_AUTHORS='dependabot[bot]' ENFORCE_HOLD_LABEL=true OPTIONS_JSON='{"linkage-mode":"advisory"}')"
assert_eq "resolves top-level draft" "draft=refuse" "$(grep '^draft=' <<<"$out")"
assert_eq "resolves top-level exempt-authors" "exempt-authors=dependabot[bot]" "$(grep '^exempt-authors=' <<<"$out")"
assert_eq "resolves top-level enforce-hold-label" "enforce-hold-label=true" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "forwards remaining contract options" 'contract-options-json={"linkage-mode":"advisory"}' "$(grep '^contract-options-json=' <<<"$out")"

out="$(run_resolve env DRAFT=allow OPTIONS_JSON='{"draft":"refuse","exempt-authors":"dependabot[bot],melodic-standards-sync[bot]","enforce-hold-label":true}')"
assert_eq "options-json overrides draft" "draft=refuse" "$(grep '^draft=' <<<"$out")"
assert_eq "options-json overrides exempt-authors" "exempt-authors=dependabot[bot],melodic-standards-sync[bot]" "$(grep '^exempt-authors=' <<<"$out")"
assert_eq "options-json overrides enforce-hold-label" "enforce-hold-label=true" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "strips handled keys from contract-options-json" 'contract-options-json={}' "$(grep '^contract-options-json=' <<<"$out")"

if GITHUB_OUTPUT="$scratch/out" OPTIONS_JSON='{"bogus":true}' bash "$RESOLVE" 2>/dev/null; then
  echo "FAIL: unknown option should fail" >&2
  exit 1
fi
echo "PASS: rejects unknown option key"

if GITHUB_OUTPUT="$scratch/out" DRAFT=invalid bash "$RESOLVE" 2>/dev/null; then
  echo "FAIL: invalid draft should fail" >&2
  exit 1
fi
echo "PASS: rejects invalid draft value"

DRAFT_POLICY=allow EVENT_DRAFT=true CONTRACT_ONLY=false bash "$DRAFT"
echo "PASS: draft=allow passes on draft PR"

DRAFT_POLICY=refuse EVENT_DRAFT=false CONTRACT_ONLY=false bash "$DRAFT"
echo "PASS: draft=refuse passes on ready PR"

DRAFT_POLICY=refuse EVENT_DRAFT='' CONTRACT_ONLY=false bash "$DRAFT"
echo "PASS: draft=refuse passes on merge_group (empty EVENT_DRAFT)"

if DRAFT_POLICY=refuse EVENT_DRAFT=true CONTRACT_ONLY=false bash "$DRAFT" 2>/dev/null; then
  echo "FAIL: draft=refuse must fail on draft PR" >&2
  exit 1
fi
echo "PASS: draft=refuse fails on draft PR"
