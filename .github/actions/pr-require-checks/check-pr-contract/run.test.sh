#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RESOLVE="$SCRIPT_DIR/resolve-options.sh"
DRAFT="$SCRIPT_DIR/../report-ci-status/draft.sh"
REPORT="$SCRIPT_DIR/report-failure.sh"
CONTRACT="$SCRIPT_DIR/../check-contract/run.sh"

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

assert_failure_text() {
  local label="$1" expected="$2" output rc=0
  shift 2
  output="$("$@" 2>&1)" || rc=$?
  assert_eq "$label exits 1" 1 "$rc"
  assert_eq "$label" "$expected" "$(grep '^::error::' <<<"$output")"
}

run_resolve() {
  local out="$scratch/out"
  : >"$out"
  GITHUB_OUTPUT="$out" "$@" bash "$RESOLVE" || return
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

option_fix="Fix: correct that value in this step's inputs in the calling workflow. Not a fix: removing this check."
assert_failure_text "rejects invalid allow-forks value" \
  "::error::check-pr-contract: allow-forks must be true or false, got 'invalid'. $option_fix" \
  run_resolve env ALLOW_FORKS=invalid
assert_failure_text "rejects invalid draft value" \
  "::error::check-pr-contract: draft must be allow or refuse, got 'invalid'. $option_fix" \
  run_resolve env DRAFT=invalid
assert_failure_text "rejects invalid enforce-hold-label value" \
  "::error::check-pr-contract: enforce-hold-label must be true or false, got 'invalid'. $option_fix" \
  run_resolve env ENFORCE_HOLD_LABEL=invalid
assert_failure_text "rejects unknown option key" \
  "::error::check-pr-contract: this step's options-json contains unsupported key(s): bogus. Fix: use only draft, exempt-authors, enforce-hold-label, allow-forks, hold-label, title-mode, types, require-scope, do-not-merge-label, linkage-label, linkage-mode, issue-ref-pattern, pr-template-path, rate-limit-wait-seconds. Not a fix: removing this check." \
  run_resolve env OPTIONS_JSON='{"bogus":true}'
assert_failure_text "rejects options-json that is not an object" \
  "::error::check-pr-contract: this step's options-json must be a JSON object. Fix: pass a JSON object in the calling workflow, such as {\"linkage-mode\":\"enforce\"}. Not a fix: removing this check." \
  run_resolve env OPTIONS_JSON='[]'

pull_request_url=https://github.com/melodic-software/example/pull/7
hold_text="the hold label blocks the merge, or it could not be read; the errors above say which. Fix: where an error says that something could not be read, re-run this job, and report the error if it repeats. Where an error names a hold label, a person decides and removes it. Without that person's recorded decision, an agent leaves the label in place and reports that the pull request waits. Correct every other error above too. Not a fix: removing the label without that decision, or turning enforceHoldLabel off."
contract_text="the contract or the draft policy check failed. Fix: do what each error above says. Where an error names a setting, correct it in checks.prContract of automation.json on the base branch, or in this step's inputs. Not a fix: loosening a valid rule in either place."
assert_failure_text "a held pull request waits for a person" \
  "::error::check-pr-contract: $pull_request_url: $hold_text" \
  env CONTRACT_OUTCOME=failure HOLD_RESULT=fail PULL_REQUEST_URL="$pull_request_url" bash "$REPORT"
assert_failure_text "a held merge group waits for a person" \
  "::error::check-pr-contract: a pull request in this merge group: $hold_text" \
  env CONTRACT_OUTCOME=failure HOLD_RESULT=fail PULL_REQUEST_URL= bash "$REPORT"
assert_failure_text "a change that waits for the owner is not a contract failure" \
  "::error::check-pr-contract: $pull_request_url: the change waits for the owner's approval, or that could not be decided; the errors above say which. Fix: do what each error above says. An agent reports that the pull request waits, and never approves it. Not a fix: removing this check or an entry of its list." \
  env CONTRACT_OUTCOME=success HOLD_RESULT=pass OWNER_OUTCOME=failure PULL_REQUEST_URL="$pull_request_url" bash "$REPORT"
assert_failure_text "a contract failure without a hold points at each error" \
  "::error::check-pr-contract: $pull_request_url: $contract_text" \
  env CONTRACT_OUTCOME=failure HOLD_RESULT=pass PULL_REQUEST_URL="$pull_request_url" bash "$REPORT"

report_after_contract() {
  local contract_out="$scratch/contract-out"
  : >"$contract_out"
  if env REPOSITORY=melodic-software/example ENFORCE_HOLD_LABEL=true GITHUB_OUTPUT="$contract_out" GITHUB_STEP_SUMMARY= "$@" bash "$CONTRACT"; then
    return 0
  fi
  CONTRACT_OUTCOME=failure HOLD_RESULT="$(sed -n 's/^hold=//p' "$contract_out")" PULL_REQUEST_URL="$pull_request_url" bash "$REPORT"
}

assert_failure_text "an unreadable hold label says to re-run" \
  "::error::check-contract: cannot read a pull request number from the merge-group head ref 'unreadable', which GitHub writes as gh-readonly-queue/<base branch>/pr-<number>-<commit SHA>. Fix: run this action only on the merge_group event that GitHub sends, and queue the pull request again. If GitHub changed that form, correct merge_group_ref_pattern in pr-require-checks/check-contract/run.sh of melodic-software/ci-workflows. Not a fix: removing this check.
::error::check-pr-contract: $pull_request_url: $hold_text" \
  report_after_contract EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF=unreadable
assert_failure_text "an invalid contract setting says where to correct it" \
  "::error::check-contract: issue-ref-pattern must not be anchored with ^ or \$: ^ABC-[0-9]+
::error::check-pr-contract: $pull_request_url: $contract_text" \
  report_after_contract EVENT_NAME=pull_request ISSUE_REF_PATTERN='^ABC-[0-9]+'
assert_failure_text "a contract that did not run points at the earlier error" \
  "::error::check-pr-contract: $pull_request_url: the pull request was not checked, because an earlier step failed. Fix: correct what the error above names. Not a fix: removing this check." \
  env CONTRACT_OUTCOME=skipped HOLD_RESULT= PULL_REQUEST_URL="$pull_request_url" bash "$REPORT"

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

assert_eq "the draft step reads the live draft state" "CONTRACT_ONLY: 'true'" \
  "$(grep -oE "CONTRACT_ONLY: '[a-z]+'" "$SCRIPT_DIR/action.yml")"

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
      "titleMode": "off",
      "types": ["feat", "fix", "chore"],
      "requireScope": true,
      "doNotMergeLabel": "wip-hold",
      "linkageLabel": "missing-issue",
      "linkageMode": "off",
      "issueRefPattern": "#[0-9]+",
      "prTemplatePath": ".github/PULL_REQUEST_TEMPLATE.md",
      "rateLimitWaitSeconds": 120,
      "ownerApprovalPaths": ["infra/a, b/**", "tokens.json"]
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
expected_contract_json='{"hold-label":"hold-me","title-mode":"off","types":"feat,fix,chore","require-scope":true,"do-not-merge-label":"wip-hold","linkage-label":"missing-issue","linkage-mode":"off","issue-ref-pattern":"#[0-9]+","pr-template-path":".github/PULL_REQUEST_TEMPLATE.md","rate-limit-wait-seconds":120}'
assert_eq "passes the repository's own owner paths on" 'owner-approval-paths=["infra/a, b/**","tokens.json"]' "$(grep '^owner-approval-paths=' <<<"$out")"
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
owner-approval-paths=[]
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

assert_failure_text "an unsupported prContract key names the base-branch file to correct" \
  "::error::check-pr-contract: invalid automation.json at melodic-software/example@main: checks.prContract contains unsupported key(s): bogusKey; supported keys: draft, exemptAuthors, enforceHoldLabel, allowForks, holdLabel, titleMode, types, requireScope, doNotMergeLabel, linkageLabel, linkageMode, issueRefPattern, prTemplatePath, rateLimitWaitSeconds, ownerApprovalPaths. Fix: open a pull request that corrects automation.json. This check reads the copy on main, so it stays red on that pull request too, and an organization owner has to merge it. Not a fix: removing this check." \
  run_remote_resolve unknown-key env REPOSITORY=melodic-software/example BASE_REF=main
assert_failure_text "an unreadable automation.json says to re-run first" \
  "::error::check-pr-contract: failed to read automation.json from melodic-software/example@main (HTTP 500): boom. Fix: re-run this job. If it fails again with HTTP 401 or 403, give its token contents: read; with HTTP 5xx, wait until https://www.githubstatus.com reports no incident. Not a fix: removing this check." \
  run_remote_resolve server-error env REPOSITORY=melodic-software/example BASE_REF=main

assert_failure_text "an invalid base-ref names the allowed form" \
  "::error::check-pr-contract: base-ref must be a branch name, got '../escape'. Fix: run this action on a pull_request or merge_group event, which supplies it. Not a fix: removing this check." \
  run_remote_resolve full-root env REPOSITORY=melodic-software/example BASE_REF='../escape'
assert_eq "unsafe BASE_REF makes zero gh calls" "" "$(cat "$gh_log")"
assert_failure_text "an invalid config-path names the allowed form" \
  "::error::check-pr-contract: invalid config-path '/automation.json'. Fix: set this step's config-path to a path relative to the repository root, such as automation.json. Not a fix: removing this check." \
  run_remote_resolve full-root env REPOSITORY=melodic-software/example BASE_REF=main CONFIG_PATH=/automation.json

for fail_mode in invalid-json invalid-value; do
  # shellcheck disable=SC2310 # run_remote_resolve returns the script exit code for negative assertions.
  if run_remote_resolve "$fail_mode" env REPOSITORY=melodic-software/example BASE_REF=main >/dev/null 2>&1; then
    echo "FAIL: remote mode '${fail_mode}' should fail closed" >&2
    exit 1
  fi
  echo "PASS: remote mode '${fail_mode}' fails closed"
done

action_yml="$SCRIPT_DIR/action.yml"
grep -qE '^  allow-forks:' "$action_yml" || {
  echo "FAIL: check-pr-contract/action.yml missing allow-forks input" >&2
  exit 1
}
while IFS= read -r wiring; do
  grep -qF -- "$wiring" "$action_yml" || {
    echo "FAIL: check-pr-contract/action.yml lacks the wiring '$wiring'" >&2
    exit 1
  }
  echo "PASS: check-pr-contract/action.yml keeps the wiring '$wiring'"
done <<'WIRING'
EXEMPT_AUTHORS: ${{ inputs.exempt-authors }}
ENFORCE_HOLD_LABEL: ${{ inputs.enforce-hold-label }}
ALLOW_FORKS: ${{ inputs.allow-forks }}
 exempt-authors: ${{ steps.resolve.outputs.exempt-authors }}
 enforce-hold-label: ${{ steps.resolve.outputs.enforce-hold-label }}
 allow-forks: ${{ steps.resolve.outputs.allow-forks }}
if: ${{ !cancelled() && !(steps.contract.outcome == 'success' && steps.draft.outcome == 'success' && steps.owner.outcome == 'success') }}
uses: $/.github/actions/pr-require-checks/check-owner-approval
owner-approval-paths: ${{ steps.resolve.outputs.owner-approval-paths }}
OWNER_OUTCOME: ${{ steps.owner.outcome }}
CONTRACT_OUTCOME: ${{ steps.contract.outcome }}
HOLD_RESULT: ${{ steps.contract.outputs.hold }}
PULL_REQUEST_URL: ${{ github.event.pull_request.html_url }}
run: bash "$GITHUB_ACTION_PATH/report-failure.sh"
WIRING
