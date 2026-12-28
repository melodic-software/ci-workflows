#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

checks="${BASH_SOURCE[0]%/*}/../pr-require-checks"
# shellcheck source=../pr-require-checks/gate-helpers.sh
source "$checks/gate-helpers.sh"
# shellcheck source=../pr-require-checks/check-contract/title-rule.sh
source "$checks/check-contract/title-rule.sh"

IFS= read -r title
set_type_rule '[a-z]+'
[[ "$title" =~ $title_regex ]]

checkout_file() {
  if [[ ! -e $1 ]]; then
    printf '%s' /dev/null
    return
  fi
  [[ -f $1 && "$(realpath -- "$1")" == "$PWD/$1" ]] || return 1
  printf '%s' "$1"
}

automation="$(checkout_file "$OWN_AUTOMATION")"
convention="$(checkout_file "$OWN_CONVENTION")"
options="$(jq -c -f "$checks/check-pr-contract/contract-options.jq" "$automation")"
read_json_option "$options" types TYPES
read_json_option "$options" require-scope REQUIRE_SCOPE
response="$(mktemp "${RUNNER_TEMP:?}/title-rule.XXXXXXXX")"
trap 'rm -f -- "$response"' EXIT
jq -n --rawfile automation "$automation" --rawfile convention "$convention" \
  '{data:{repository:{automation:{text:$automation},convention:{text:$convention}}}}' >"$response"
resolve_title_rule "$response"
problem="$(title_problem "$title")"
[[ -z $problem ]]
