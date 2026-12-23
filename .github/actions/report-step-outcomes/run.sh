#!/usr/bin/env bash
set -euo pipefail

job="${GITHUB_JOB:?GITHUB_JOB is required}"
outcome_line='^([^=|]+)=(success|failure|cancelled|skipped)?$'

reject_outcomes() {
  echo "::error::report-step-outcomes: in job '${job}', the \`outcomes\` input $1. Rule: it lists every step to judge, one \`name=\${{ steps.<id>.outcome }}\` per line. Fix: correct that input in the workflow. Not a fix: deleting the line, or removing this step."
  exit 2
}

rows=''
steps=0
failed=()
while read -r line; do
  line="${line%$'\r'}"
  [[ -n "$line" ]] || continue
  if ! [[ "$line" =~ $outcome_line ]]; then
    reject_outcomes "has a malformed line: '${line//'%'/%25}'"
  fi
  name="${BASH_REMATCH[1]}"
  outcome="${BASH_REMATCH[2]:-skipped}"
  steps=$((steps + 1))
  rows+="| ${name} | ${outcome} |"$'\n'
  echo "${name}: ${outcome}"
  if [[ "$outcome" == failure ]]; then
    failed+=("$name")
  fi
done <<<"${OUTCOMES:-}"

if ((steps == 0)); then
  reject_outcomes 'names no step'
fi

printf '### Step outcomes: %s\n\n| Step | Outcome |\n| --- | --- |\n%s\n' "$job" "$rows" >>"${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"

if ((${#failed[@]} > 0)); then
  printf -v names '%s, ' "${failed[@]}"
  names="${names%, }"
  echo "::error::Job '${job}': ${#failed[@]} of ${steps} steps failed: ${names//'%'/%25}. Rule: no step in this job's \`outcomes\` list may fail. Fix: open the log of each named step in this job and correct the cause of the error it reports. Not a fix: dropping a step from \`outcomes\`, skipping it, or re-running until it passes."
  exit 1
fi
echo "No step failed (${steps} reported)."
