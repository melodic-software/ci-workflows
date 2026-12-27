#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail
shopt -s inherit_errexit

: "${GITHUB_OUTPUT:?}" "${RUNNER_TEMP:?}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../actions/_shared/workflow-command.sh
source "$SCRIPT_DIR/../actions/_shared/workflow-command.sh"
# shellcheck source=../actions/_shared/agent-stage-git.sh
source "$SCRIPT_DIR/../actions/_shared/agent-stage-git.sh"

target="$(git rev-parse --verify HEAD)"
git_isolated read-tree "$target"
clean_outputs() {
  git_isolated clean -d --force --force "$@"
}

removals="$(clean_outputs --dry-run)"
if [[ -n "$removals" ]]; then
  clean_outputs --quiet
  echo "::warning::Removed setup outputs that the target commit does not ignore to keep them out of the agent's patch."
  while IFS= read -r removal; do
    print_plain_line "$removal"
  done <<<"$removals"
fi
outputs="$(mktemp "$RUNNER_TEMP/setup-outputs.XXXXXXXX")"
git_isolated ls-files --others --ignored --exclude-standard -z >"$outputs"
printf 'setup-outputs=%s\n' "$outputs" >>"$GITHUB_OUTPUT"
