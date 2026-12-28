#!/usr/bin/env bash
set -euo pipefail

report() {
  local outcome="$1" files="$2" schema="$3"
  local fix="${4:-correct that key or value; if the key is unknown, spell it as the schema does or delete it}"
  local other_fix='' not_a_fix='deleting or moving the file, or setting an option'
  [[ "$outcome" == failure ]] || return 0
  if [[ "$files" == docs/review ]]; then
    other_fix=', or delete the file if the repository needs no sections of its own'
    not_a_fix='setting an option'
  fi
  echo "::error title=Configuration schemas::$files does not match $schema, or the validator could not start. The log above names each file, key and rule. Fix: $fix$other_fix. If the log shows a download error instead, re-run the job. Not a fix: $not_a_fix in the caller workflow (no option turns this check off)."
}

report "${AUTOMATION_CONFIG:-}" automation.json 'ci-workflows schemas/v1/automation.schema.json'
report "${AUTOMATION_CONFIG_LOAD:-}" automation.json 'the repository rules for automation settings' \
  'follow the advice above for each invalid setting, capability, activity or escalation trigger'
if [[ "${AUTOMATION_CONFIG_BROKER:-}" == failure ]]; then
  echo "::error title=Configuration schemas::The token broker that runs today would refuse automation.json. With this merged, it would give this repository no token, and no review could post. The log above names each key. Fix: in azure-iac, update the parser commit in src/lanes-token-broker/settings-parser/shared-files.json and run node shared-files.mjs update in that directory. Follow Take a newer settings parser in docs/runbook.md, deploy with release-deploy.yml, then re-run this job. Not a fix: moving the key elsewhere in the file."
fi
report "${DEPENDABOT_CONFIG:-}" .github/dependabot.yml "the vendor.dependabot schema of check-jsonschema"
report "${WORKFLOWS:-}" .github/workflows "the vendor.github-workflows schema of check-jsonschema"
report "${REVIEW_PROMPTS:-}" docs/review 'the review prompt section format (## focus, ## skip, ## blocking, or ## risk, ## architecture, ## decisions; <!-- mode: replace -->, <!-- mode: off -->, or first-line <!-- review-base: replace -->; at most 3072 bytes)'
exit 1
