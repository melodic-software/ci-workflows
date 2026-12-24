#!/usr/bin/env bash
set -uo pipefail

GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-}"
GITHUB_OUTPUT="${GITHUB_OUTPUT:-}"
TOKENS="${TOKENS:-}"
RESPONSES="${RESPONSES:-}"
OUTSIDE="${OUTSIDE:-}"
EMIT_CALLS_OUTPUT="${EMIT_CALLS_OUTPUT:-false}"

# shellcheck source=../setup-api-budget/api-budget.bash
. "$(dirname -- "${BASH_SOURCE[0]}")/../setup-api-budget/api-budget.bash" || exit 0

append_summary() {
  [[ -n $1 && -n $GITHUB_STEP_SUMMARY && ! -d $GITHUB_STEP_SUMMARY ]] || return 0
  printf '%s\n' "$1" >>"$GITHUB_STEP_SUMMARY" 2>/dev/null || true
}

append_output() {
  [[ -n $1 && -n $GITHUB_OUTPUT && ! -d $GITHUB_OUTPUT ]] || return 0
  printf '%s\n' "$1" >>"$GITHUB_OUTPUT" 2>/dev/null || true
}

emit_plain() {
  [[ -n $1 ]] || return 0
  printf '%s\n' "$1"
  append_summary "$1"
}

emit_stops() {
  local stops
  declare -F api_budget_emit_stops >/dev/null || return 0
  stops=$(api_budget_emit_stops)
  [[ -n $stops ]] || return 0
  printf '%s\n' "$stops"
  append_summary "${stops//::notice title=api-stop::/api-stop }"
}

for file in $RESPONSES; do
  [[ -f $file ]] && api_budget_read github-token "$file" >/dev/null
done

emit_stops

costs=()
counts=()
names=()
budget=()
for name in $TOKENS; do
  if [[ ! $name =~ ^[a-z][a-z0-9-]{0,39}$ ]]; then
    echo "::warning::api-budget: skipped a token name that is not lower-case kebab case"
    continue
  fi
  names+=("$name")
  calls=$(api_budget_emit_calls "$name")
  if [[ -n $calls ]]; then
    emit_plain "$calls"
    n=${calls#api-calls "$name"=}
    n=${n%% *}
    [[ $n =~ ^[0-9]+$ ]] || n=unknown
  else
    n=0
  fi
  [[ $EMIT_CALLS_OUTPUT != true ]] || counts+=("$name-calls=$n")
  budget_lines=$(api_budget_emit "$name")
  [[ -n $budget_lines ]] || continue
  budget+=("$budget_lines")
  cost=${budget_lines##*cost=}
  costs+=("$name-cost=${cost/na/unknown}")
done

outside=()
for step in $OUTSIDE; do
  if [[ ! $step =~ ^[A-Za-z0-9._/:-]{1,80}$ ]]; then
    echo "::warning::api-budget: skipped an outside step name with other characters"
    continue
  fi
  outside+=("$step")
done
((${#outside[@]} == 0)) || emit_plain "api-uncounted github-token ${outside[*]}"
emit_plain "$(api_budget_emit_routes "${names[@]}")"
if declare -F api_budget_emit_content >/dev/null; then
  emit_plain "$(api_budget_emit_content)"
fi
for budget_lines in "${budget[@]}"; do
  emit_plain "$budget_lines"
done
((${#counts[@]} == 0)) || append_output "calls=${counts[*]}"
if ((${#costs[@]} > 0)); then
  append_summary "${costs[*]}"
  append_output "costs=${costs[*]}"
fi
exit 0
