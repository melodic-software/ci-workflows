#!/usr/bin/env bash
set -euo pipefail

action_path="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
contract="$action_path/contracts/pulumi-oidc-policies.json"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

urn_one='urn:pulumi:production::project::github:index/actionsVariable:ActionsVariable::one-ci-policy'
urn_two='urn:pulumi:production::project::github:index/actionsVariable:ActionsVariable::two-ci-policy'
child_urn="urn:pulumi:production::project::component:index:Parent\$github:index/actionsVariable:ActionsVariable::child-ci-policy"

mock_pulumi="$temporary_directory/pulumi"
cat >"$mock_pulumi" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  api)
    if [[ "$2" == */oidc/issuers ]]; then
      cat "$MOCK_ISSUERS"
    elif [[ "$2" == */auth/policies/oidcissuers/* ]]; then
      cat "$MOCK_POLICY"
    else
      exit 90
    fi
    ;;
  stack)
    [[ "$2" == export ]] || exit 91
    shift 2
    output=''
    while (($#)); do
      case "$1" in
        --non-interactive) shift ;;
        --stack) shift 2 ;;
        --file) output="$2"; shift 2 ;;
        *) exit 92 ;;
      esac
    done
    [[ -n "$output" ]] || exit 93
    cp "$MOCK_STATE" "$output"
    ;;
  *) exit 94 ;;
esac
MOCK
chmod +x "$mock_pulumi"

issuers="$temporary_directory/issuers.json"
policy="$temporary_directory/policy.json"
state="$temporary_directory/state.json"
output="$temporary_directory/github-output"
stdout="$temporary_directory/stdout"
stderr="$temporary_directory/stderr"

reset_valid_fixtures() {
  requested_urns="$(jq -cn --arg one "$urn_one" --arg two "$urn_two" '[$one, $two]')"
  cat >"$issuers" <<'JSON'
{"oidcIssuers":[{"id":"b4302a8d-1111-4222-8333-123456789abc","url":"https://token.actions.githubusercontent.com"}]}
JSON
  jq -c '{version: 4, policies: .personalAllowPolicies}' "$contract" >"$policy"
  jq -cn --arg urn "$urn_one" '{deployment:{resources:[{urn:"urn:pulumi:production::project::pulumi:pulumi:Stack::project-production"},{urn:$urn}]}}' >"$state"
  : >"$output"
  : >"$stdout"
  : >"$stderr"
}

jq_edit() {
  local file="$1" filter="$2"
  shift 2
  jq "$@" "$filter" "$file" >"$file.tmp"
  mv -- "$file.tmp" "$file"
}

run_guard() {
  ACTION_PATH="${TEST_ACTION_PATH:-$action_path}" \
    GITHUB_OUTPUT="$output" \
    MOCK_ISSUERS="$issuers" \
    MOCK_POLICY="$policy" \
    MOCK_STATE="$state" \
    OPERATIONAL_RESOURCE_URNS_JSON="$requested_urns" \
    POLICY_CONTRACT="${TEST_POLICY_CONTRACT:-pulumi-oidc-policies}" \
    PULUMI_BIN="$mock_pulumi" \
    STACK_NAME="${TEST_STACK_NAME:-kyle-sexton/project/production}" \
    bash "$action_path/guard.sh" >"$stdout" 2>"$stderr"
}

expect_failure() {
  local description="$1" expected_stderr="${2:-}"
  local status
  set +e
  run_guard
  status=$?
  set -e
  if ((status == 0)); then
    printf 'FAIL: %s unexpectedly passed\n' "$description" >&2
    exit 1
  fi
  if [[ -n "$expected_stderr" ]] && ! grep -F -- "$expected_stderr" "$stderr" >/dev/null; then
    printf 'FAIL: %s did not report: %s\n' "$description" "$expected_stderr" >&2
    exit 1
  fi
  printf 'PASS: %s\n' "$description"
}

invalid_action_path="$temporary_directory/invalid-action"
mkdir -p "$invalid_action_path/contracts"
expect_invalid_contract() {
  jq "$2" "$contract" >"$invalid_action_path/contracts/pulumi-oidc-policies.json"
  reset_valid_fixtures
  TEST_ACTION_PATH="$invalid_action_path" \
    expect_failure "$1" 'bundled Pulumi OIDC policy contract is invalid'
}

reset_valid_fixtures
run_guard
grep -Fx 'existing-count=1' "$output" >/dev/null
grep -Fx 'missing-count=1' "$output" >/dev/null
grep -Fx "existing-urns-json=[\"$urn_one\"]" "$output" >/dev/null
grep -Fx "missing-urns-json=[\"$urn_two\"]" "$output" >/dev/null
grep -Fx "$urn_one" "$output" >/dev/null
printf 'PASS: exact policy and mixed established/first-apply state\n'

reset_valid_fixtures
requested_urns='[]'
run_guard
cat >"$temporary_directory/expected-policy-only-output" <<'OUTPUT'
existing-count=0
missing-count=0
existing-urns-json=[]
missing-urns-json=[]
existing-targets<<ci_runner_e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
ci_runner_e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
OUTPUT
cmp "$temporary_directory/expected-policy-only-output" "$output"
printf 'PASS: empty array performs policy-only validation with deterministic empty outputs\n'

reset_valid_fixtures
requested_urns='[]'
jq_edit "$policy" '.policies[0].rules.workflow = "Release Deploy V2"'
expect_failure 'policy-only mode still requires the exact OIDC policy' 'do not exactly match'

reset_valid_fixtures
requested_urns='[]'
jq -cn '{deployment:{resources:{}}}' >"$state"
expect_failure 'policy-only mode still requires a valid stack export shape' 'invalid stack export'

reset_valid_fixtures
jq_edit "$state" '.deployment.resources += ([
  {type:"github:index/repositoryEnvironmentDeploymentPolicy:RepositoryEnvironmentDeploymentPolicy",
   name:"pages-branch", id:"demo:github-pages:0", inputs:{value:"private-input"}},
  {type:"github:index/organizationRuleset:OrganizationRuleset",
   name:"base", id:"0", outputs:{value:"private-output"}}
] | map(.urn = "urn:pulumi:production::project::\(.type)::\(.name)" | del(.name)))'
expect_failure 'unrequested resources with unread GitHub IDs' 'Repair the state entry, then preview again'
grep -F 'pages-branch (id demo:github-pages:0)' "$stderr" >/dev/null
grep -F 'base (id 0)' "$stderr" >/dev/null
[[ ! -s "$output" && ! -s "$stdout" ]]
if grep -Eq 'private-|urn:pulumi:' "$stderr"; then
  printf 'FAIL: state details leaked into diagnostics\n' >&2
  exit 1
fi
requested_urns='[]' expect_failure 'policy-only mode rejects unread GitHub IDs' 'pages-branch'

reset_valid_fixtures
requested_urns='[]'
TEST_STACK_NAME='other/project/production' expect_failure 'policy-only mode still validates stack identity' \
  'policy contract organization does not match stack organization'

for operator in '*' '?' '.'; do
  expect_invalid_contract "bundled contract rejects Pulumi '$operator' matcher semantics" \
    ".personalAllowPolicies[0].rules.workflow += \"$operator\""
done
expect_invalid_contract 'bundled contract rejects an unknown runner environment' \
  '.personalAllowPolicies[0].rules.runner_environment = "any"'

reset_valid_fixtures
jq -cn '{deployment:{resources:[{urn:"urn:pulumi:production::project::pulumi:pulumi:Stack::project-production"}]}}' >"$state"
run_guard
grep -Fx 'existing-count=0' "$output" >/dev/null
grep -Fx 'missing-count=2' "$output" >/dev/null
printf 'PASS: first apply safely reports every operational resource absent\n'

reset_valid_fixtures
jq_edit "$policy" '.policies[0].rules.sub += "*"'
expect_failure 'Pulumi pattern metacharacter policy fails closed' 'do not exactly match'

reset_valid_fixtures
jq_edit "$policy" '.policies[0].rules.workflow = "Release Deploy V2"'
expect_failure 'near-match workflow claim fails closed' 'do not exactly match'

reset_valid_fixtures
jq_edit "$policy" '.policies[0].rules.runner_environment |= (if . == "github-hosted" then "self-hosted" else "github-hosted" end)'
expect_failure 'live policy for the other runner environment fails closed' 'do not exactly match'

reset_valid_fixtures
jq_edit "$policy" '.policies += [.policies[0]]'
expect_failure 'extra personal-token allow policy fails closed'

reset_valid_fixtures
jq --arg urn "$urn_one" '.deployment.resources += [{urn:$urn}]' "$state" >"$state.tmp"
mv -- "$state.tmp" "$state"
expect_failure 'duplicate operational URN in state fails closed' 'appears more than once'

reset_valid_fixtures
jq_edit "$issuers" '.oidcIssuers += [.oidcIssuers[0]]'
expect_failure 'duplicate matching GitHub issuer fails closed'

reset_valid_fixtures
if POLICY_CONTRACT='missing-contract' \
  ACTION_PATH="$action_path" \
  GITHUB_OUTPUT="$output" \
  OPERATIONAL_RESOURCE_URNS_JSON="$requested_urns" \
  STACK_NAME='kyle-sexton/project/production' \
  bash "$action_path/guard.sh" >"$stdout" 2>"$stderr"; then
  printf 'FAIL: unknown policy contract unexpectedly passed\n' >&2
  exit 1
fi
grep -F 'unknown policy contract' "$stderr" >/dev/null
printf 'PASS: unknown policy contract fails before authentication\n'

reset_valid_fixtures
requested_urns='["urn:pulumi:ok","urn:pulumi:ok"]'
expect_failure 'duplicate requested URNs fail before authentication' \
  'operational-resource-urns-json is invalid'

reset_valid_fixtures
requested_urns='not-json'
expect_failure 'malformed operational resource JSON fails before authentication' \
  'operational-resource-urns-json is invalid'

reset_valid_fixtures
requested_urns='{"urn":"urn:pulumi:production::project::github:index/actionsVariable:ActionsVariable::not-an-array"}'
expect_failure 'non-array operational resource JSON fails before authentication' \
  'operational-resource-urns-json is invalid'

reset_valid_fixtures
requested_urns=$'[]\n[]'
expect_failure 'multiple JSON documents fail before authentication' \
  'operational-resource-urns-json is invalid'

reset_valid_fixtures
requested_urns='["urn:pulumi:other::project::github:index/actionsVariable:ActionsVariable::wrong-stack"]'
expect_failure 'cross-stack operational URN fails before authentication' \
  'must belong to the requested stack and project'

reset_valid_fixtures
requested_urns="$(jq -cn --arg urn "$child_urn" '[$urn]')"
run_guard
grep -Fx 'existing-count=0' "$output" >/dev/null
grep -Fx 'missing-count=1' "$output" >/dev/null
printf 'PASS: documented child-resource URN is accepted\n'

reset_valid_fixtures
TEST_STACK_NAME='other/project/production' expect_failure 'contract and stack organizations must match' \
  'policy contract organization does not match stack organization'

reset_valid_fixtures
run_guard
grep -Fx 'existing-count=1' "$output" >/dev/null
printf 'PASS: two-policy pulumi-oidc-policies contract matches its exact allow set\n'

reset_valid_fixtures
jq_edit "$policy" '.policies |= map(select(.rules.repository == "melodic-software/github-iac"))'
expect_failure 'single github-iac policy does not match the two-policy contract' 'do not exactly match'

azure_sub_prefix='repo:melodic-software@58273638/azure-iac@1404939524:environment:azure-iac-production:job_workflow_ref:'

expect_invalid_azure_contract() {
  expect_invalid_contract "$1" \
    "(.personalAllowPolicies[] | select(.rules.repository == \"melodic-software/azure-iac\")) |= ($2)"
}

expect_invalid_azure_contract "a '.' in the job_workflow_ref file stem fails" \
  ".rules.sub = \"${azure_sub_prefix}melodic-software/azure-iac/.github/workflows/release.deploy.yml@refs/heads/main\""
expect_invalid_azure_contract "a '.' after the composed sub fails" '.rules.sub += "."'
expect_invalid_azure_contract "a '*' in the job_workflow_ref file stem fails" \
  ".rules.sub = \"${azure_sub_prefix}melodic-software/azure-iac/.github/workflows/*.yml@refs/heads/main\""
expect_invalid_azure_contract 'a job_workflow_ref naming another repository fails' \
  ".rules.sub = \"${azure_sub_prefix}melodic-software/github-iac/.github/workflows/release-deploy.yml@refs/heads/main\""
expect_invalid_azure_contract 'an environment-only sub without job_workflow_ref fails' \
  '.rules.sub = "repo:melodic-software@58273638/azure-iac@1404939524:environment:azure-iac-production"'
expect_invalid_azure_contract 'a job_workflow_ref at another ref fails' \
  ".rules.sub = \"${azure_sub_prefix}melodic-software/azure-iac/.github/workflows/release-deploy.yml@refs/heads/dev\""
expect_invalid_azure_contract 'an environment other than <repository>-production fails' \
  '.rules.environment = "azure-iac-staging" | .rules.sub |= sub(":environment:azure-iac-production"; ":environment:azure-iac-staging")'
for bad_workflow in 'Release_Deploy' 'Release  Deploy' ' Release Deploy' 'Release Deploy ' 'Release-' 'Release Deploy*'; do
  expect_invalid_azure_contract "workflow name '$bad_workflow' fails" \
    ".rules.workflow = \"$bad_workflow\""
done
expect_invalid_azure_contract 'a workflow name ending in a newline fails' '.rules.workflow = "Release Deploy\n"'

old_names_filter='.rules |= if .repository == "melodic-software/azure-iac" then
    .workflow = "azure-iac-production-deploy-v1" |
    .sub |= sub("/release-deploy[.]yml@"; "/azure-iac-production-deploy.yml@")
  else
    .workflow = "release-deploy" |
    .sub |= sub("/release-deploy[.]yml@"; "/github-iac-deploy.yml@")
  end'
old_names_action_path="$temporary_directory/old-names-action"
old_names_contract="$old_names_action_path/contracts/old-workflow-names.json"
mkdir -p "$old_names_action_path/contracts"
jq ".personalAllowPolicies |= map($old_names_filter)" "$contract" >"$old_names_contract"

reset_valid_fixtures
jq_edit "$policy" ".policies |= map($old_names_filter)"
TEST_ACTION_PATH="$old_names_action_path" TEST_POLICY_CONTRACT='old-workflow-names' run_guard
grep -Fx 'existing-count=1' "$output" >/dev/null
printf 'PASS: old-workflow-names contract matches its exact allow set\n'

reset_valid_fixtures
jq_edit "$policy" ".policies |= map($old_names_filter)"
expect_failure 'policies under the old workflow names do not match the pulumi-oidc-policies contract' \
  'do not exactly match'

reset_valid_fixtures
TEST_ACTION_PATH="$old_names_action_path" TEST_POLICY_CONTRACT='old-workflow-names' \
  expect_failure 'policies under the new workflow names do not match the old-workflow-names contract' \
  'do not exactly match'

reset_valid_fixtures
jq --slurpfile old "$old_names_contract" \
  '.policies += $old[0].personalAllowPolicies' "$policy" >"$policy.tmp"
mv -- "$policy.tmp" "$policy"
expect_failure 'old and new policies held together do not match pulumi-oidc-policies' 'do not exactly match'
TEST_ACTION_PATH="$old_names_action_path" TEST_POLICY_CONTRACT='old-workflow-names' \
  expect_failure 'old and new policies held together do not match old-workflow-names' 'do not exactly match'

never_deployed_export='{"version":3,"deployment":{"manifest":{"time":"0001-01-01T00:00:00Z","magic":"","version":""},"secrets_providers":{"type":"service"},"metadata":{}}}'

reset_valid_fixtures
printf '%s' "$never_deployed_export" >"$state"
run_guard
grep -Fx 'existing-count=0' "$output" >/dev/null
grep -Fx 'missing-count=2' "$output" >/dev/null
printf 'PASS: never-deployed export reports every operational resource absent\n'

reset_valid_fixtures
requested_urns='[]'
printf '%s' "$never_deployed_export" >"$state"
run_guard
grep -Fx 'existing-count=0' "$output" >/dev/null
printf 'PASS: never-deployed export passes policy-only mode\n'

reset_valid_fixtures
printf '%s' '{"version":3}' >"$state"
run_guard
grep -Fx 'missing-count=2' "$output" >/dev/null
printf 'PASS: export with a version and no deployment counts as zero resources\n'

for bad_export in \
  '{"version":3,"deployment":{"manifest":' \
  'not json' \
  '{}' \
  '{"version":2}' \
  '{"version":3,"deployment":{}}' \
  '{"version":3,"deployment":{"manifest":{},"resources":{}}}' \
  '{"version":3,"deployment":{"manifest":{},"resources":null}}' \
  '{"version":3,"deployment":{"manifest":{},"pending_operations":[{}]}}' \
  '{"version":3,"deployment":"opaque"}' \
  '{"version":3,"checkpoint":{}}' \
  '{"version":3,"features":null}' \
  '{"version":3,"features":false}' \
  '{"version":1}' \
  '{"version":1,"deployment":{}}' \
  '{"version":1,"deployment":{"manifest":"opaque"}}' \
  '{"version":1,"deployment":{"manifest":{},"pending_operations":[]}}' \
  '{"version":1,"deployment":{"manifest":{},"resources":null}}' \
  '{"version":1,"features":[],"deployment":{"manifest":{}}}'; do
  reset_valid_fixtures
  printf '%s' "$bad_export" >"$state"
  expect_failure "malformed export fails closed: $bad_export" 'invalid stack export'
done

reset_valid_fixtures
printf '%s' '{"version":1,"deployment":{"manifest":{"magic":"00000000","time":"2026-01-01T00:00:00Z","version":""}}}' >"$state"
run_guard
grep -Fx 'existing-count=0' "$output" >/dev/null
grep -Fx 'missing-count=2' "$output" >/dev/null
printf 'PASS: Pulumi Cloud version-1 never-deployed export counts as zero resources\n'

reset_valid_fixtures
jq -cn --arg urn "$urn_one" '{version:1,deployment:{manifest:{magic:"00000000",time:"2026-01-01T00:00:00Z",version:""},resources:[{urn:$urn}]}}' >"$state"
run_guard
grep -Fx 'existing-count=1' "$output" >/dev/null
grep -Fx 'missing-count=1' "$output" >/dev/null
printf 'PASS: a version-1 export carrying resources is not treated as empty\n'

reset_valid_fixtures
requested_urns="$(jq -cn '[range(0; 256) | "urn:pulumi:production::project::github:index/actionsVariable:ActionsVariable::var-\(.)"]')"
run_guard
grep -Fx 'existing-count=0' "$output" >/dev/null
grep -Fx 'missing-count=256' "$output" >/dev/null
printf 'PASS: maximum 256 operational URNs are accepted\n'

reset_valid_fixtures
requested_urns="$(jq -cn '[range(0; 257) | "urn:pulumi:production::project::github:index/actionsVariable:ActionsVariable::var-\(.)"]')"
expect_failure '257 operational URNs fail before authentication' 'operational-resource-urns-json is invalid'

printf 'Pulumi deployment guard contract tests passed.\n'
