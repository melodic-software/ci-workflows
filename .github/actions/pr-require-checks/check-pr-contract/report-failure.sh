#!/usr/bin/env bash
set -euo pipefail

location="${PULL_REQUEST_URL:-a pull request in this merge group}"

if [[ "${ON_UNREADABLE:-}" == warn && "${CONTRACT_UNREADABLE:-}" == true && "${DRAFT_OUTCOME:-}" != failure ]]; then
  echo "::warning::check-pr-contract: ${location}: not checked again, because the pull request, its merge queue or the settings could not be read, or its body could not be checked; the log above says which. The earlier check of the same pull request still counts."
  exit 0
fi

if [[ "${CONTRACT_OUTCOME:-}" == skipped ]]; then
  problem='the pull request was not checked, because an earlier step failed'
  fix='correct what the error above names'
  not_a_fix='removing this check'
elif [[ "${HOLD_RESULT:-}" == fail ]]; then
  problem='the hold label blocks the merge, or it could not be read; the errors above say which'
  fix="where an error says that something could not be read, re-run this job, and report the error if it repeats. Where an error names a hold label, a person decides and removes it, unless the review workflow added it: its comment on the pull request says what releases that one. Without that person's recorded decision, an agent leaves the label in place and reports that the pull request waits. Correct every other error above too"
  not_a_fix='removing the label without that decision, or turning enforceHoldLabel off'
else
  problem='the contract or the draft policy check failed'
  fix="do what each error above says. Where an error names a setting, correct it in checks.prContract of automation.json on the base branch, or in this step's inputs"
  not_a_fix='loosening a valid rule in either place'
fi

echo "::error::check-pr-contract: ${location}: ${problem}. Fix: ${fix}. Not a fix: ${not_a_fix}."
exit 1
