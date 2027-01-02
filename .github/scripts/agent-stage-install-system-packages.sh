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
  | (.key | ltrimstr("apt:")) + (if .value == "latest" then "" else "=\(.value)" end)' <<<"$base$cloud")"
[[ -n "$declared" ]] || exit 0
mapfile -t packages <<<"$declared"

missing=()
for package in "${packages[@]}"; do
  if ! [[ "$package" =~ ^[a-z0-9][a-z0-9+.-]+(:[a-z0-9]+)?(=[A-Za-z0-9][A-Za-z0-9.+:~-]*)?$ && "$package" != *- ]]; then
    echo "::error::[bootstrap.packages] of mise declares an apt package that the setup of an agent cannot install. Fix: give each package only a version, or \"latest\"."
    printf '%q\n' "$package"
    exit 1
  fi
  [[ "$(dpkg-query --show --showformat='${db:Status-Status}' "${package%%=*}" 2>/dev/null)" == installed && "$package" != *=* ]] ||
    missing+=("$package")
done
[[ ${#missing[@]} -gt 0 ]] || exit 0

limit=(sudo -n timeout --kill-after=5)
apt=(apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=3 -qq)
install=("${apt[@]}" install -y --no-install-recommends "${missing[@]}")
"${limit[@]}" 240 "${install[@]}" || { "${limit[@]}" 60 "${apt[@]}" update && "${limit[@]}" 240 "${install[@]}"; } || {
  echo "::error::apt-get ended with exit code $? (124: stopped at the time limit), so the agent would miss packages that the default branch declares: ${missing[*]}"
  exit 1
}
