#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit
: "${GITHUB_REPOSITORY:?}" "${TRUSTED_REF:?}"

query='query($owner: String!, $name: String!, $base: String!, $cloud: String!) {
  repository(owner: $owner, name: $name) {
    base: object(expression: $base) { ... on Blob { text } }
    cloud: object(expression: $cloud) { ... on Blob { text } }
  }
}'
files="$(gh api graphql -f query="$query" -f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}" \
  -f base="$TRUSTED_REF:mise.toml" -f cloud="$TRUSTED_REF:mise.cloud.toml")"

parse_toml() {
  python3 -I -c 'import json, sys, tomllib; json.dump(tomllib.load(sys.stdin.buffer), sys.stdout, default=str)'
}

base="$(jq -r '.data.repository.base.text // empty' <<<"$files" | parse_toml)"
cloud="$(jq -r '.data.repository.cloud.text // empty' <<<"$files" | parse_toml)"
declared="$(jq -r --slurp '
  (.[0].bootstrap.packages // {}) + (.[1].bootstrap.packages // {})
  | to_entries[] | select(.key | startswith("apt:") or (contains(":") | not))
  | "\(.key)=\(.value)"' <<<"$base$cloud")"
[[ -n "$declared" ]] || exit 0
mapfile -t entries <<<"$declared"

pattern='^apt:([a-z0-9][a-z0-9+.-]*[a-z0-9+.](:[a-z0-9]+)?)=([A-Za-z0-9]([A-Za-z0-9.+:~-]*[A-Za-z0-9.+~])?)$'
missing=()
for entry in "${entries[@]}"; do
  if ! [[ "$entry" =~ $pattern ]]; then
    echo "::error::The setup of an agent cannot install an entry of [bootstrap.packages], which the next line shows. Fix: write it as \"apt:<package>\" = \"latest\" or with a version, without other options."
    printf '%q\n' "$entry"
    exit 1
  fi
  name="${BASH_REMATCH[1]}" version="${BASH_REMATCH[3]}"
  if [[ "$version" != latest ]]; then
    missing+=("$name=$version")
  elif [[ "$(dpkg-query --show --showformat='${db:Status-Status}' "$name" 2>/dev/null)" != installed ]]; then
    missing+=("$name")
  fi
done
[[ ${#missing[@]} -gt 0 ]] || exit 0

limit=(sudo -n timeout --kill-after=5)
apt=(apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=3 -qq)
install=("${apt[@]}" install -y --no-install-recommends "${missing[@]}")
"${limit[@]}" 240 "${install[@]}" || { "${limit[@]}" 60 "${apt[@]}" update && "${limit[@]}" 240 "${install[@]}"; } || {
  echo "::error::apt-get ended with exit code $? (124: stopped at the time limit), so the agent would miss packages that the default branch declares: ${missing[*]}"
  exit 1
}
