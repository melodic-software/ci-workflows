#!/usr/bin/env bash
set -euo pipefail

report() {
  local outcome="$1" files="$2" schema="$3"
  local other_fix='' not_a_fix='deleting or moving the file, or setting an option'
  [[ "$outcome" == failure ]] || return 0
  if [[ "$files" == docs/review ]]; then
    other_fix=', or delete the file if the repository needs no sections of its own'
    not_a_fix='setting an option'
  fi
  echo "::error title=Configuration schemas::$files does not match $schema, or the validator could not start. The log above names each file, key and rule. Fix: correct that key or value; if the key is unknown, spell it as the schema does or delete it$other_fix. If the log shows a download error instead, re-run the job. Not a fix: $not_a_fix in the caller workflow (no option turns this check off)."
}

report "${AUTOMATION_CONFIG:-}" automation.json 'ci-workflows schemas/v1/automation.schema.json'
report "${AUTOMATION_CONFIG_LOAD:-}" automation.json 'the rules of the loader that the automation lanes use'
report "${DEPENDABOT_CONFIG:-}" .github/dependabot.yml "the vendor.dependabot schema of check-jsonschema"
report "${WORKFLOWS:-}" .github/workflows "the vendor.github-workflows schema of check-jsonschema"
report "${REVIEW_PROMPTS:-}" docs/review 'the format of review prompt overrides in docs/automation-policy.md of ci-workflows'
exit 1
