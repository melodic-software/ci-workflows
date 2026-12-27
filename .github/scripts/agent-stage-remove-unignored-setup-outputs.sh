#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

clean_what_the_patch_export_would_add() {
  git -c core.excludesFile=/dev/null clean -d --force --force "$@"
}

removals="$(clean_what_the_patch_export_would_add --dry-run)"
if [[ -z "$removals" ]]; then
  exit 0
fi
clean_what_the_patch_export_would_add --quiet
echo "::warning::Removed setup outputs that the checked-out commit does not ignore, because they would become part of the agent's patch. The commit is older than their .gitignore entry on the default branch."
printf '%s\n' "$removals"
