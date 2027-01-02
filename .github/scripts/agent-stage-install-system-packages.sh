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

packages=()
for file in base cloud; do
  declared="$(jq -r --arg file "$file" '.data.repository[$file].text // empty' <<<"$files" | parse_toml | jq -r '
    .bootstrap.packages // {} | to_entries[] | select(.key | startswith("apt:"))
    | (.key | ltrimstr("apt:")) + (if .value == "latest" then "" else "=\(.value)" end)')"
  [[ -z "$declared" ]] || mapfile -t -O "${#packages[@]}" packages <<<"$declared"
done

missing=()
for package in "${packages[@]}"; do
  if ! [[ "$package" =~ ^[a-z0-9][a-z0-9+.-]+(:[a-z0-9]+)?(=[A-Za-z0-9][A-Za-z0-9.+:~-]*)?$ ]]; then
    echo "::error::[bootstrap.packages] of mise declares an apt package that the setup of an agent cannot install. Fix: give each package only a version, or \"latest\"."
    printf '%q\n' "$package"
    exit 1
  fi
  [[ "$(dpkg-query --show --showformat='${db:Status-Status}' "${package%%=*}" 2>/dev/null)" == installed && "$package" != *=* ]] ||
    missing+=("$package")
done
[[ ${#missing[@]} -gt 0 ]] || exit 0

apt=(sudo -n timeout -k 2 120 apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=3 -qq)
install=("${apt[@]}" install -y --no-install-recommends "${missing[@]}")
"${install[@]}" || { "${apt[@]}" update && "${install[@]}"; }
