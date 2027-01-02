#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit
: "${GITHUB_REPOSITORY:?}" "${TRUSTED_REF:?}"

scratch="$(mktemp -d)"
is_read=false
trap '[[ "$is_read" == true ]] || echo "::error::The setup of an agent cannot read mise.toml and mise.cloud.toml of the default branch (HTTP ${GH_HTTP_STATUS:-unknown}): $(escape_data "${GH_MESSAGE:-}"). Fix: start the run again."; rm -rf -- "$scratch"' EXIT
gh_stdout="$scratch/gh-stdout"
gh_stderr="$scratch/gh-stderr"
gh_headers="$scratch/gh-headers"
export gh_stderr gh_headers
# shellcheck source=../actions/_shared/workflow-command.sh
source "${BASH_SOURCE[0]%/*}/../actions/_shared/workflow-command.sh"
# shellcheck source=../actions/pr-require-checks/gh-api.sh
source "${BASH_SOURCE[0]%/*}/../actions/pr-require-checks/gh-api.sh"

query='query($owner: String!, $name: String!, $base: String!, $cloud: String!) {
  repository(owner: $owner, name: $name) {
    base: object(expression: $base) { ... on Blob { text } }
    cloud: object(expression: $cloud) { ... on Blob { text } }
  }
}'
gh_api POST graphql -f query="$query" -f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}" \
  -f base="$TRUSTED_REF:mise.toml" -f cloud="$TRUSTED_REF:mise.cloud.toml"
is_read=true

parse_toml() {
  python3 -I -c 'import json, sys, tomllib; json.dump(tomllib.load(sys.stdin.buffer), sys.stdout, default=str)'
}

base="$(jq -r '.data.repository.base.text // empty' "$gh_stdout" | parse_toml)"
cloud="$(jq -r '.data.repository.cloud.text // empty' "$gh_stdout" | parse_toml)"
declared="$(jq -r --slurp '
  (.[0].bootstrap.packages // {}) + (.[1].bootstrap.packages // {})
  | to_entries[] | select(.key | startswith("apt:") or (contains(":") | not))
  | "\(.key)=\(.value)"' <<<"$base$cloud")"
[[ -n "$declared" ]] || exit 0
mapfile -t entries <<<"$declared"

pattern='^apt:([a-z0-9][a-z0-9+.-]*[a-z0-9+.](:[a-z0-9]+)?)=latest$'
missing=()
for entry in "${entries[@]}"; do
  if ! [[ "$entry" =~ $pattern ]]; then
    echo "::error::The setup of an agent cannot install an entry of [bootstrap.packages], which the next line shows. Fix: write it as \"apt:<package>\" = \"latest\"."
    printf '%q\n' "$entry"
    exit 1
  fi
  name="${BASH_REMATCH[1]}"
  [[ "$(dpkg-query --show --showformat='${db:Status-Status}' "$name" 2>/dev/null)" == installed ]] || missing+=("$name")
done
[[ ${#missing[@]} -gt 0 ]] || exit 0

limit=(sudo -n timeout --kill-after=5)
apt=(apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=3 -qq)
list_unknown() { LC_ALL=C comm -23 <(printf '%s\n' "${missing[@]%:*}" | LC_ALL=C sort -u) <(apt-cache pkgnames | LC_ALL=C sort -u); }
unknown="$(list_unknown)"
fix="correct the name in [bootstrap.packages]"
if [[ -n "$unknown" ]]; then
  "${limit[@]}" 60 "${apt[@]}" -o APT::Update::Error-Mode=any update || fix="start the run again, because apt-get could not refresh every package list"
  unknown="$(list_unknown)"
fi
if [[ -n "$unknown" ]]; then
  echo "::error::The default branch declares a package that apt does not list under exactly this name. Fix: $fix: ${unknown//$'\n'/ }"
  exit 1
fi
install=("${apt[@]}" install -y --no-install-recommends "${missing[@]}")
"${limit[@]}" 180 "${install[@]}" || {
  "${limit[@]}" 40 dpkg --configure -a || echo "::warning::dpkg could not finish the interrupted installation."
  "${limit[@]}" 60 "${apt[@]}" update && "${limit[@]}" 180 "${install[@]}"
} || {
  echo "::error::apt-get ended with exit code $? (124: stopped at the time limit), so the agent would miss packages that the default branch declares: ${missing[*]}"
  exit 1
}
