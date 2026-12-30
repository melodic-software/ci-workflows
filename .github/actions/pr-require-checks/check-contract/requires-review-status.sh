#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

repository="$1"
branch="$(jq -rn --arg branch "${2#refs/heads/}" '$branch | @uri')"
action_directory="${BASH_SOURCE[0]%/*}"

scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
gh_stdout="$scratch/gh-stdout"
gh_stderr="$scratch/gh-stderr"
gh_headers="$scratch/gh-headers"
export gh_stderr gh_headers
# shellcheck source=../gate-helpers.sh
source "$action_directory/../gate-helpers.sh"
# shellcheck source=../gh-api.sh
source "$action_directory/../gh-api.sh"

gh_api GET "repos/${repository}/rules/branches/${branch}?per_page=100"
jq -e --slurpfile policy "$action_directory/../../resolve-review-status/policy.json" '
  any(.[]; .type == "merge_queue") and any(.[]; .type == "required_status_checks"
    and any(.parameters.required_status_checks[];
      .context == $policy[0].context and .integration_id == $policy[0].writerAppId))
' <"$gh_stdout" >/dev/null
