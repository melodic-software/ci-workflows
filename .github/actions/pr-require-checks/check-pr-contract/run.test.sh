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

out="$(run_resolve env DRAFT=refuse EXEMPT_AUTHORS='dependabot[bot]' ENFORCE_HOLD_LABEL=true ALLOW_FORKS=true OPTIONS_JSON='{"linkage-mode":"advisory"}')"
assert_eq "resolves top-level draft" "draft=refuse" "$(grep '^draft=' <<<"$out")"
assert_eq "resolves top-level exempt-authors" "exempt-authors=dependabot[bot],melodic-standards-sync[bot]" "$(grep '^exempt-authors=' <<<"$out")"
assert_eq "resolves top-level enforce-hold-label" "enforce-hold-label=true" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "resolves top-level allow-forks" "allow-forks=true" "$(grep '^allow-forks=' <<<"$out")"
assert_eq "forwards remaining contract options" 'contract-options-json={"linkage-mode":"advisory"}' "$(grep '^contract-options-json=' <<<"$out")"

out="$(run_resolve env DRAFT=allow OPTIONS_JSON='{"draft":"refuse","exempt-authors":"dependabot[bot],melodic-standards-sync[bot]","enforce-hold-label":true,"allow-forks":true}')"
assert_eq "options-json overrides draft" "draft=refuse" "$(grep '^draft=' <<<"$out")"
assert_eq "options-json overrides exempt-authors" "exempt-authors=dependabot[bot],melodic-standards-sync[bot]" "$(grep '^exempt-authors=' <<<"$out")"
assert_eq "options-json overrides enforce-hold-label" "enforce-hold-label=true" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "options-json overrides allow-forks" "allow-forks=true" "$(grep '^allow-forks=' <<<"$out")"
assert_eq "strips handled keys from contract-options-json" 'contract-options-json={}' "$(grep '^contract-options-json=' <<<"$out")"

out="$(run_resolve env)"
assert_eq "defaults allow-forks to false" "allow-forks=false" "$(grep '^allow-forks=' <<<"$out")"
assert_eq "defaults enforce-hold-label to true" "enforce-hold-label=true" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "exempts the shared authors by default" "exempt-authors=dependabot[bot],melodic-standards-sync[bot]" "$(grep '^exempt-authors=' <<<"$out")"

out="$(run_resolve env EXEMPT_AUTHORS=' custom[bot] , dependabot[bot],,custom[bot]' OPTIONS_JSON='{"enforce-hold-label":false}')"
assert_eq "adds an author once to the shared authors" "exempt-authors=dependabot[bot],melodic-standards-sync[bot],custom[bot]" "$(grep '^exempt-authors=' <<<"$out")"
assert_eq "options-json false turns the hold label off" "enforce-hold-label=false" "$(grep '^enforce-hold-label=' <<<"$out")"

if GITHUB_OUTPUT="$scratch/out" ALLOW_FORKS=invalid bash "$RESOLVE" 2>/dev/null; then
  echo "FAIL: invalid allow-forks should fail" >&2
  exit 1
fi
echo "PASS: rejects invalid allow-forks value"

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

stub_bin="$scratch/bin"
mkdir -p "$stub_bin"
gh_log="$scratch/gh.log"

cat >"$stub_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${STUB_GH_LOG:?}"
if [[ "${1:-}" != api ]]; then
  echo "unexpected gh subcommand: $*" >&2
  exit 1
fi
shift
method=""
endpoint=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -X)
      method="$2"
      shift 2
      ;;
    -H)
      shift 2
      ;;
    -i)
      shift
      ;;
    *)
      endpoint="$1"
      shift
      ;;
  esac
done

case "${STUB_GH_MODE:-}" in
  full-root)
    if [[ "$endpoint" == "repos/melodic-software/example/contents/automation.json?ref=main" ]]; then
      printf 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n'
      cat <<'JSON'
{
  "schemaVersion": 1,
  "checks": {
    "prContract": {
      "draft": "refuse",
      "exemptAuthors": ["dependabot[bot]", "melodic-standards-sync[bot]"],
      "enforceHoldLabel": true,
      "allowForks": true,
      "holdLabel": "hold-me",
      "types": ["feat", "fix", "chore"],
      "requireScope": true,
      "doNotMergeLabel": "wip-hold",
      "linkageLabel": "missing-issue",
      "linkageMode": "enforce",
      "issueRefPattern": "#[0-9]+",
      "prTemplatePath": ".github/PULL_REQUEST_TEMPLATE.md",
      "rateLimitWaitSeconds": 120
    }
  }
}
JSON
      exit 0
    fi
    ;;
  dot-github-fallback)
    if [[ "$endpoint" == "repos/melodic-software/example/contents/automation.json?ref=release%2Fv1" ]]; then
      printf 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}\n'
      echo 'gh: Not Found (HTTP 404)' >&2
      exit 1
    fi
    if [[ "$endpoint" == "repos/melodic-software/example/contents/.github/automation.json?ref=release%2Fv1" ]]; then
      printf 'HTTP/2.0 200 OK\r\n\r\n'
      printf '{"schemaVersion":1,"checks":{"prContract":{"draft":"refuse","exemptAuthors":["renovate[bot]"],"enforceHoldLabel":true,"linkageMode":"enforce"}}}\n'
      exit 0
    fi
    ;;
  no-pr-contract)
    printf 'HTTP/2.0 200 OK\r\n\r\n{"schemaVersion":1,"checks":{}}\n'
    exit 0
    ;;
  hold-off)
    printf 'HTTP/2.0 200 OK\r\n\r\n{"schemaVersion":1,"checks":{"prContract":{"enforceHoldLabel":false}}}\n'
    exit 0
    ;;
  not-found-both)
    printf 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}\n'
    echo 'gh: Not Found (HTTP 404)' >&2
    exit 1
    ;;
  invalid-json)
    printf 'HTTP/2.0 200 OK\r\n\r\n{not-valid-json\n'
    exit 0
    ;;
  unknown-key)
    printf 'HTTP/2.0 200 OK\r\n\r\n{"schemaVersion":1,"checks":{"prContract":{"bogusKey":true}}}\n'
    exit 0
    ;;
  invalid-value)
    printf 'HTTP/2.0 200 OK\r\n\r\n{"schemaVersion":1,"checks":{"prContract":{"rateLimitWaitSeconds":3601}}}\n'
    exit 0
    ;;
  server-error)
    printf 'HTTP/2.0 500 Internal Server Error\r\n\r\n{"message":"boom"}\n'
    echo 'gh: boom (HTTP 500)' >&2
    exit 1
    ;;
esac

printf 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"unexpected endpoint: %s %s"}\n' "$method" "$endpoint"
echo "gh: unexpected endpoint ${method} ${endpoint} (HTTP 404)" >&2
exit 1
EOF
chmod +x "$stub_bin/gh"

run_remote_resolve() {
  local mode="$1" rc=0
  shift
  local out="$scratch/out"
  : >"$out"
  : >"$gh_log"
  PATH="$stub_bin:$PATH" \
    STUB_GH_MODE="$mode" \
    STUB_GH_LOG="$gh_log" \
    GH_API_RETRY_BASE_SECONDS=0 \
    GH_TOKEN=test-token \
    GITHUB_OUTPUT="$out" \
    "$@" bash "$RESOLVE" || rc=$?
  cat "$out"
  return "$rc"
}

out="$(run_remote_resolve full-root env REPOSITORY=melodic-software/example BASE_REF=main)"
assert_eq "loads draft from base-branch automation.json" "draft=refuse" "$(grep '^draft=' <<<"$out")"
assert_eq "loads exempt-authors from base-branch automation.json" "exempt-authors=dependabot[bot],melodic-standards-sync[bot]" "$(grep '^exempt-authors=' <<<"$out")"
assert_eq "loads enforce-hold-label from base-branch automation.json" "enforce-hold-label=true" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "loads allow-forks from base-branch automation.json" "allow-forks=true" "$(grep '^allow-forks=' <<<"$out")"
expected_contract_json='{"hold-label":"hold-me","types":"feat,fix,chore","require-scope":true,"do-not-merge-label":"wip-hold","linkage-label":"missing-issue","linkage-mode":"enforce","issue-ref-pattern":"#[0-9]+","pr-template-path":".github/PULL_REQUEST_TEMPLATE.md","rate-limit-wait-seconds":120}'
assert_eq "translates all checks.prContract keys into contract-options-json" "contract-options-json=${expected_contract_json}" "$(grep '^contract-options-json=' <<<"$out")"

out="$(run_remote_resolve full-root env REPOSITORY=melodic-software/example BASE_REF=main DRAFT=allow ENFORCE_HOLD_LABEL=false ALLOW_FORKS=false EXEMPT_AUTHORS='custom[bot]' OPTIONS_JSON='{"linkage-mode":"advisory","hold-label":"override-hold"}')"
assert_eq "explicit env DRAFT overrides base-branch config" "draft=allow" "$(grep '^draft=' <<<"$out")"
assert_eq "explicit env EXEMPT_AUTHORS overrides base-branch config" "exempt-authors=dependabot[bot],melodic-standards-sync[bot],custom[bot]" "$(grep '^exempt-authors=' <<<"$out")"
assert_eq "explicit env ENFORCE_HOLD_LABEL overrides base-branch config" "enforce-hold-label=false" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "explicit env ALLOW_FORKS overrides base-branch config" "allow-forks=false" "$(grep '^allow-forks=' <<<"$out")"
actual_contract_json="$(grep '^contract-options-json=' <<<"$out" | sed 's/^contract-options-json=//')"
assert_eq "OPTIONS_JSON overrides checks.prContract linkage-mode" "advisory" "$(jq -r '.["linkage-mode"]' <<<"$actual_contract_json")"
assert_eq "OPTIONS_JSON overrides checks.prContract hold-label" "override-hold" "$(jq -r '.["hold-label"]' <<<"$actual_contract_json")"
assert_eq "preserves unoverridden checks.prContract types" "feat,fix,chore" "$(jq -r '.types' <<<"$actual_contract_json")"

out="$(run_remote_resolve full-root env REPOSITORY=melodic-software/example BASE_REF=main DRAFT=allow OPTIONS_JSON='{"draft":"refuse","exempt-authors":""}')"
assert_eq "OPTIONS_JSON overrides explicit DRAFT" "draft=refuse" "$(grep '^draft=' <<<"$out")"
assert_eq "OPTIONS_JSON clears only the added exempt-authors" "exempt-authors=dependabot[bot],melodic-standards-sync[bot]" "$(grep '^exempt-authors=' <<<"$out")"

out="$(run_remote_resolve dot-github-fallback env REPOSITORY=melodic-software/example BASE_REF=refs/heads/release/v1)"
assert_eq "falls back to .github/automation.json on 404" "draft=refuse" "$(grep '^draft=' <<<"$out")"
assert_eq "loads exempt-authors from .github/automation.json" "exempt-authors=dependabot[bot],melodic-standards-sync[bot],renovate[bot]" "$(grep '^exempt-authors=' <<<"$out")"
assert_eq "loads enforce-hold-label from .github/automation.json" "enforce-hold-label=true" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "loads linkage-mode from .github/automation.json" 'contract-options-json={"linkage-mode":"enforce"}' "$(grep '^contract-options-json=' <<<"$out")"

out="$(run_remote_resolve no-pr-contract env REPOSITORY=melodic-software/example BASE_REF=main)"
expected_defaults='draft=allow
exempt-authors=dependabot[bot],melodic-standards-sync[bot]
enforce-hold-label=true
allow-forks=false
contract-options-json={}'
assert_eq "a repository without prContract gets every shared default" "$expected_defaults" "$(grep -v '^api-calls ' <<<"$out")"

out="$(run_remote_resolve hold-off env REPOSITORY=melodic-software/example BASE_REF=main)"
assert_eq "enforceHoldLabel false in automation.json turns the hold label off" "enforce-hold-label=false" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "a prContract without exemptAuthors keeps the shared authors" "exempt-authors=dependabot[bot],melodic-standards-sync[bot]" "$(grep '^exempt-authors=' <<<"$out")"

untrusted_dir="$scratch/untrusted-head"
mkdir -p "$untrusted_dir"
printf '{"schemaVersion":1,"checks":{"prContract":{"draft":"refuse","exemptAuthors":["attacker"]}}}\n' >"$untrusted_dir/automation.json"
out="$(cd "$untrusted_dir" && run_remote_resolve not-found-both env REPOSITORY=melodic-software/example BASE_REF=main)"
assert_eq "404 fallback defaults draft to allow and ignores working tree" "draft=allow" "$(grep '^draft=' <<<"$out")"
assert_eq "404 fallback keeps the shared exempt-authors and ignores working tree" "exempt-authors=dependabot[bot],melodic-standards-sync[bot]" "$(grep '^exempt-authors=' <<<"$out")"
assert_eq "404 fallback defaults enforce-hold-label to true" "enforce-hold-label=true" "$(grep '^enforce-hold-label=' <<<"$out")"
assert_eq "404 fallback defaults allow-forks to false" "allow-forks=false" "$(grep '^allow-forks=' <<<"$out")"
assert_eq "404 fallback defaults contract-options-json to empty object" 'contract-options-json={}' "$(grep '^contract-options-json=' <<<"$out")"

out="$(run_remote_resolve full-root env REPOSITORY=melodic-software/example BASE_REF=main SKIP_REMOTE_CONFIG=true)"
assert_eq "SKIP_REMOTE_CONFIG skips remote fetch" "draft=allow" "$(grep '^draft=' <<<"$out")"
assert_eq "SKIP_REMOTE_CONFIG makes zero gh calls" "" "$(cat "$gh_log")"

for fail_mode in invalid-json unknown-key invalid-value server-error; do
  # shellcheck disable=SC2310 # run_remote_resolve returns the script exit code for negative assertions.
  if run_remote_resolve "$fail_mode" env REPOSITORY=melodic-software/example BASE_REF=main >/dev/null 2>&1; then
    echo "FAIL: remote mode '${fail_mode}' should fail closed" >&2
    exit 1
  fi
  echo "PASS: remote mode '${fail_mode}' fails closed"
done

# shellcheck disable=SC2310 # run_remote_resolve returns the script exit code for negative assertions.
if run_remote_resolve full-root env REPOSITORY=melodic-software/example BASE_REF='../escape' >/dev/null 2>&1; then
  echo "FAIL: unsafe BASE_REF should fail closed" >&2
  exit 1
fi
assert_eq "unsafe BASE_REF makes zero gh calls" "" "$(cat "$gh_log")"
echo "PASS: unsafe BASE_REF fails closed before calling gh"

action_yml="$SCRIPT_DIR/action.yml"
grep -qE '^  allow-forks:' "$action_yml" || {
  echo "FAIL: check-pr-contract/action.yml missing allow-forks input" >&2
  exit 1
}
# shellcheck disable=SC2016 # Literal GitHub Actions expression under test.
grep -qF 'ALLOW_FORKS: ${{ inputs.allow-forks }}' "$action_yml" || {
  echo "FAIL: check-pr-contract/action.yml does not pass ALLOW_FORKS to resolve-options.sh" >&2
  exit 1
}
# shellcheck disable=SC2016 # Literal GitHub Actions expression under test.
grep -qF 'allow-forks: ${{ steps.resolve.outputs.allow-forks }}' "$action_yml" || {
  echo "FAIL: check-pr-contract/action.yml does not wire allow-forks to check-contract" >&2
  exit 1
}
echo "PASS: check-pr-contract/action.yml wires allow-forks end to end"
