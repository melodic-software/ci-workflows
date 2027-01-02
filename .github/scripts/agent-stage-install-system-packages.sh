#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

read_configuration() {
  python3 -I -c 'import json, sys, tomllib; json.dump(tomllib.load(sys.stdin.buffer), sys.stdout, default=str)' <"$1"
}

packages=()
for file in mise.toml mise.cloud.toml; do
  [[ -f "$file" ]] || continue
  declared="$(read_configuration "$file" | jq -r '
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
