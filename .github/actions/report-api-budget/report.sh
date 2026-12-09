#!/usr/bin/env bash

GITHUB_ACTION_PATH="${GITHUB_ACTION_PATH:-}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-}"
GITHUB_OUTPUT="${GITHUB_OUTPUT:-}"
TOKENS="${TOKENS:-}"
RESPONSES="${RESPONSES:-}"

# shellcheck source=/dev/null
. "$GITHUB_ACTION_PATH/api-budget.bash" || exit 0
for file in $RESPONSES; do
  [[ -f $file ]] && api_budget_read github-token "$file" >/dev/null
done
costs=()
names=()
budget=()
for name in $TOKENS; do
  [[ $name =~ ^[a-z][a-z0-9-]{0,39}$ ]] || {
    echo "::warning::api-budget: skipped a token name that is not lower-case kebab case"
    continue
  }
  names+=("$name")
  calls=$(api_budget_emit_calls "$name")
  printf '%s\n' "$calls"
  echo "api-calls ${calls#*title=api-calls::}" >>"$GITHUB_STEP_SUMMARY"
  lines=$(api_budget_emit "$name")
  [[ -n $lines ]] || continue
  budget+=("$lines")
  cost=${lines##*cost=}
  costs+=("$name-cost=${cost/na/unknown}")
done
lines=$(api_budget_emit_routes "${names[@]}")
if [[ -n $lines ]]; then
  printf '%s\n' "$lines"
  printf '%s\n' "${lines//::notice title=api-routes::/api-routes }" >>"$GITHUB_STEP_SUMMARY"
fi
for lines in "${budget[@]}"; do
  printf '%s\n' "$lines"
  printf '%s\n' "${lines//::notice title=api-budget::/api-budget: }" >>"$GITHUB_STEP_SUMMARY"
done
if ((${#costs[@]} > 0)); then
  echo "${costs[*]}" >>"$GITHUB_STEP_SUMMARY"
  echo "costs=${costs[*]}" >>"$GITHUB_OUTPUT"
fi
exit 0
