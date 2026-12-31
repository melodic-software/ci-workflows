#!/usr/bin/env bash
set -uo pipefail

library="${1:?}" folder="${2:?}"
# shellcheck source=/dev/null
MELODIC_SETUP_LIBONLY=1 source "$library"
LOG="$folder/git-hooks.log"
export SETUP_LOG="$LOG" DEGRADED_EVENTS="$folder/missing-tools"

has_only_safe_remotes() {
  lefthook dump --format json 2>>"$LOG" | jq --exit-status '
    all(.remotes[]?; (.git_url | startswith("https://")) and (.ref // "" | startswith("-") | not))
  ' >>"$LOG" 2>&1
}

if [[ -f lefthook.yml ]] && command -v lefthook >/dev/null && ! has_only_safe_remotes; then
  record_degraded_tool "git-hooks:$PWD" 'lefthook.yml is not valid, or a remote in it has no https address or a ref that starts with -'
  exit
fi
install_checkout_hooks "$PWD"
