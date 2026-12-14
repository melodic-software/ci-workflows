#!/usr/bin/env bash
set -euo pipefail

if command -v golangci-lint >/dev/null 2>&1; then
  exit 0
fi

version="2.15.0"
sha256="9b7fe6a6bf6334b98decf8d86b11415ea7889afdabdd1959fdce23af2a9ebcea"
archive_name="golangci-lint-${version}-linux-amd64.tar.gz"
member="golangci-lint-${version}-linux-amd64/golangci-lint"
url="https://github.com/golangci/golangci-lint/releases/download/v${version}/${archive_name}"
runtime_root="${RUNNER_TEMP:?}/ci-workflows/golangci-lint"
destination="${runtime_root}/golangci-lint"
github_path="${GITHUB_PATH:?GITHUB_PATH is not set}"

if [[ -x "$destination" ]]; then
  echo "$runtime_root" >>"$github_path"
  exit 0
fi

work="$(mktemp -d "${RUNNER_TEMP}/golangci-lint.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
mkdir -p -- "$runtime_root"

curl -q --fail --silent --show-error --location \
  --proto '=https' --proto-redir '=https' \
  --connect-timeout 10 --max-time 120 \
  --retry 8 --retry-all-errors --retry-max-time 300 \
  --output "$work/$archive_name" -- "$url"

printf '%s  %s\n' "$sha256" "$work/$archive_name" |
  sha256sum --check --strict -
tar -xzf "$work/$archive_name" -C "$work" -- "$member"
install -m 0755 -- "$work/$member" "$destination"
actual="$("$destination" version --short)"
[[ "$actual" == "$version" ]] || {
  echo "::error::Expected golangci-lint $version, got $actual." >&2
  exit 2
}
echo "$runtime_root" >>"$github_path"
